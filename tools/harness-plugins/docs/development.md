# Development

[Plugin guide](../README.md) | [Architecture](architecture.md) | [Configuration](configuration.md) | [MCP tools](mcp-tools.md) | [Drivers](drivers.md) | [Troubleshooting](troubleshooting.md)

## Runtime and filesystem invariants

- **Stdio purity & cancellation-safe progress**: `mcp-server.ts` redirects `console.log`, `console.info`, and `console.debug` to `process.stderr` immediately at startup so stray library output never corrupts MCP JSON-RPC frames on `stdout`, and halts any `_meta.progressToken` timer strictly before writing a `tools/call` response or processing `notifications/cancelled`.
- **Fast cold paths**: `hook-stop.ts` uses zero workspace imports on non-cancelled turns and exits `{}` immediately when the versioned daemon socket is absent. `daemon-main.ts` defers importing `driver-acp` and `driver-codex` until first driver use, and bounds `daemon-v<v>.startup.log` in O(1) (`<= 64 KiB` total, `<= 16 KiB` per entry; see [Configuration](configuration.md)).
- **Zero browser runtime bloat & split CSS budgets**: `packages/panel-ui` compiles self-contained `card.html` (`<= 48 KiB` UTF-8, bundling card-scoped CSS only) and `panel.html` (`<= 96 KiB` UTF-8, bundling base + panel CSS) into `packages/host-mcp/src/generated/ui-assets.ts` at build time (`pnpm run build:ui`), keeping `preact`, `@modelcontextprotocol/ext-apps`, and `esbuild` strictly in `devDependencies`.
- **No wrapper subagents**: Both plugins operate via direct MCP invocation (`7+1` tools; see [MCP tools](mcp-tools.md)). `scripts/validate-agy-plugins.mjs` asserts that neither plugin ships an `agents/` directory alongside `agy plugin validate --strict`.
- **Minimize parent-context duplication**: Avoid feeding identical or overlapping payloads into the parent agent's context window across multiple channels or turns. Pass large on-disk inputs by file reference (`promptFile`), omit child intermediate chatter from model-facing responses, avoid repeated polling turns when background wakeup paths exist, and deliver each settled answer slice or approval payload through a single canonical channel rather than echoing the same content across shell notifications, UI wake messages, and MCP tool results (see [MCP tools](mcp-tools.md)).
- **Process-tree ownership & protocol bumps**: Whenever IPC schemas, state stores, or `pids-v*` ledgers change incompatibly, increment `DAEMON_PROTOCOL_VERSION` in [`packages/core/src/daemon/protocol.ts`](../packages/core/src/daemon/protocol.ts) (the single authoritative version constant).

## Extending drivers and host plugins

1. **New child harness protocol**: Create `packages/driver-<name>` implementing `SubagentDriver` (see [Architecture](architecture.md)), register it via `createLazyDriver('<name>', ...)` in `packages/host-mcp/src/daemon-main.ts`, add its workspace entry to `dependencyWorkspacePackages` in `scripts/stage-agy-plugins.mjs`, and extend config/panel sections if the driver exposes custom persistent preferences.
2. **New host harness plugin**: Add `packages/host-<target>` consuming `@hagency/subagent-core` and shared UI assets without duplicating driver, choice-resolution, or permission logic; link to [Configuration](configuration.md) and [MCP tools](mcp-tools.md) as the single authoritative contract definitions.

## Build, test, stage, and validate

Requires Node.js `>= 22.12` (or `^20.19.0`) and `pnpm`.

### WSL / Linux / macOS (`sh`)

```sh
cd tools/harness-plugins
pnpm install
pnpm test              # Runs build:ui && tsc -b && vitest run (isolated XDG_CONFIG_HOME)
pnpm run stage:agy     # Materializes locked runtime into each plugin's staging area & swaps atomically
pnpm run validate:agy  # Asserts zero agents/ dir and runs `agy plugin validate --strict` on both plugins
```

### Native Windows (`PowerShell`)

```powershell
Set-Location tools\harness-plugins
pnpm install
pnpm test; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm run stage:agy; if ($LASTEXITCODE -ne 0) { exit $LASTEXITCODE }
pnpm run validate:agy
```

### Verification expectations

- **Hermetic default tests**: `vitest.global-setup.ts` creates and removes a run-scoped temporary `XDG_CONFIG_HOME` directory so developer `~/.config/hagency/harness-plugins.json` files never leak into tests.
- **Packaged UI & cross-OS checks**: `host-mcp.test.ts` exercises staged `mcp-entry.mjs --data-dir ...` outside the checkout across both UI-negotiated (`io.modelcontextprotocol/ui`) and CLI (`uiNegotiated=false`) handshakes, asserts `tools/list` byte budgets and zero stale tool-name hints, verifies single-file CSP-compatible HTML invariants, and executes Preact UI components against the full `(state, stopReason)` matrix, detached wake notifications, and approval forms.

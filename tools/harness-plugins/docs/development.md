# Development

[Plugin guide](../README.md) | [Architecture](architecture.md) | [Configuration](configuration.md) | [MCP tools](mcp-tools.md) | [Drivers](drivers.md) | [Troubleshooting](troubleshooting.md)

## Runtime and filesystem invariants

- **Stdio purity on MCP servers**: `mcp-server.ts` redirects `console.log`, `console.info`, and `console.debug` to `process.stderr` immediately at startup so stray library output never corrupts MCP JSON-RPC frames on `stdout`.
- **Fast cold paths**: `hook-stop.ts` uses zero workspace imports on non-cancelled turns and exits `{}` immediately when `daemon-v7.sock` is absent. `daemon-main.ts` defers importing `driver-acp` and `driver-codex` until first driver use, and bounds `daemon-v7.startup.log` in O(1) (`<= 64 KiB` total, `<= 16 KiB` per entry).
- **Zero browser runtime bloat in staged plugins**: `packages/panel-ui` compiles self-contained `card.html` (`<= 48 KiB` UTF-8) and `panel.html` (`<= 96 KiB` UTF-8) into `packages/host-mcp/src/generated/ui-assets.ts` at build time (`pnpm run build:ui`), keeping `preact`, `@modelcontextprotocol/ext-apps`, and `esbuild` strictly in `devDependencies` so `plugins/*/scripts/runtime/node_modules/` ships zero browser packages.
- **Caller-isolated environment & CAS config writes**: `DaemonClient` forwards sanitized caller environment context so `XDG_CONFIG_HOME`, `HOME`, `USERPROFILE`, `PATH`, `CODEX_HOME`, and `DSH_HOME` resolve per caller rather than from daemon bootstrap (see [Configuration](configuration.md) for the authoritative CAS lockfile and ceiling contract).
- **Process-tree ownership & protocol bumps**: Whenever IPC schemas, state stores, or `pids-v*` ledgers change incompatibly, increment `DAEMON_PROTOCOL_VERSION` in `packages/core/src/daemon/protocol.ts` (versioning both POSIX sockets and default/custom Windows Named Pipes).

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
pnpm run validate:agy  # Runs `agy plugin validate --strict` on both plugins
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
- **Packaged UI & cross-OS checks**: `host-mcp.test.ts` exercises staged `mcp-entry.mjs --data-dir ...` outside the checkout across both UI-negotiated (`io.modelcontextprotocol/ui`) and CLI (`uiNegotiated=false`) handshakes, verifies single-file CSP-compatible HTML invariants (no external asset URLs, `fetch`, `WebSocket`, `eval`, or `new Function`), and executes Preact UI components against Markdown edge cases, retained transcript transitions, and consecutive approval forms.

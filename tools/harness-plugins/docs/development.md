# Development

[Plugin guide](../README.md) | [Architecture](architecture.md) | [Configuration](configuration.md) | [Drivers](drivers.md) | [Troubleshooting](troubleshooting.md)

## Runtime and filesystem invariants

- **Stdio purity on MCP servers**: `mcp-server.ts` redirects `console.log`, `console.info`, and `console.debug` to `process.stderr` immediately at startup so stray library output never corrupts MCP JSON-RPC frames on `stdout`.
- **Fast cold paths**: `hook-stop.ts` uses only Node built-ins (`node:fs`, `node:net`, `node:os`, `node:path`) and exits `{}` immediately if `daemon-v5.sock` is absent. `daemon-main.ts` defers importing `driver-acp` and `driver-codex` until first driver use, and bounds each entry and rotation of `daemon-v5.startup.log` in O(1) (`<= 64 KiB` total, `<= 16 KiB` per entry).
- **Caller-isolated environment & config**: `DaemonClient` forwards sanitized caller environment context on `listTargets`, `run`, and `resume` so `XDG_CONFIG_HOME`, `HOME`, `PATH`, `CODEX_HOME`, and `DSH_HOME` resolve from the calling client rather than the first process that spawned the shared daemon. `buildChildEnvironment` scrubs host recursion/credential prefixes (`ANTIGRAVITY_*`, `AGY_*`, `DSH_*` except `DSH_HOME` and `DSH_AGENTS_HOME`, `T3CODE_*`, `T3_ACP_*`, `ORCA_AGENT_*`) plus `CLAUDE_CONFIG_DIR`, `ELECTRON_RUN_AS_NODE`, `NODE_OPTIONS`, `LD_LIBRARY_PATH`, and `DYLD_LIBRARY_PATH`, and sets `NO_BROWSER=1`.
- **Process-tree ownership & `EPIPE` safety**: On Linux, PID ledger entries in `pids-v5/` remain recorded until the entire `-pgid` process group is gone (verifying `/proc/<pid>/stat` start tokens before signaling). On native `win32`, `dispose()` terminates live process trees via `taskkill /T /F` and sweeps surviving `CreationDate`-bounded descendants via `Win32_Process` if the wrapper exited on `stdin` EOF, avoiding recycled PIDs. WSL `.cmd`/`.bat` shims launch via `cmd.exe /d /c call <winPath> ...`, and `child.stdin` / `stdout` / `stderr` attach error listeners so early exits never raise unhandled `EPIPE` errors.
- **Daemon protocol bumps**: Whenever IPC request/response shapes or `pids-v*` ledger formats change incompatibly, increment `DAEMON_PROTOCOL_VERSION` in `packages/core/src/daemon/protocol.ts` so new clients bind a clean side-by-side endpoint without colliding with older daemons.

## Extending drivers and host plugins

1. **New child harness protocol**: Create `packages/driver-<name>` implementing `SubagentDriver` (subscribing once to `proc.exited` and routing idle exits to `sink.onClosed`), register it via `createLazyDriver('<name>', ...)` in `packages/host-mcp/src/daemon-main.ts`, and add its workspace entry to `dependencyWorkspacePackages` in `scripts/stage-agy-plugins.mjs`.
2. **New host harness plugin**: Add `packages/host-<target>` consuming `@hagency/subagent-core` (`DaemonClient` or `SessionPool`) without duplicating driver or permission logic; link to [Configuration](configuration.md) and [MCP tools](mcp-tools.md) as the single authoritative contract definitions.

## Build, test, stage, and validate

Requires Node.js `>= 22.12` (or `^20.19.0`) and `pnpm`. Run from `tools/harness-plugins`:

```sh
pnpm install
pnpm test              # Runs tsc -b && vitest run (with run-scoped isolated XDG_CONFIG_HOME)
pnpm run stage:agy     # Materializes locked runtime directly into each plugin's staging area & swaps atomically
pnpm run validate:agy  # Runs `agy plugin validate --strict` on both plugins

# From the hagency-kit repository root:
git diff --check
```

### Verification expectations

- **Hermetic unit & E2E tests**: `vitest.global-setup.ts` creates and removes a run-scoped temporary `XDG_CONFIG_HOME` directory so developer `~/.config/hagency/subagents.json` files never leak into tests and no temp directories are left behind. Place targeted behavior tests in the closest owning package (`core`, `driver-acp`, `driver-codex`, or `host-mcp`).
- **Cross-OS & live harness checks**: After changing `interop.ts`, `supervisor.ts`, `wire.ts`, `ndjson-stream.ts`, or `stage-agy-plugins.mjs`, verify native Windows `node.exe` execution (`< /dev/null` when invoked from WSL) and opt-in live MCP flows against installed ACP / Codex binaries.

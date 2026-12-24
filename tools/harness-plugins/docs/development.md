# Development

[Plugin guide](../README.md) | [Architecture](architecture.md) | [Configuration](configuration.md) | [MCP tools](mcp-tools.md) | [Drivers](drivers.md) | [Troubleshooting](troubleshooting.md)

## Runtime and filesystem invariants

- **Stdio purity, zero-token logging & cancellation-safe progress**: `mcp-server.ts` redirects `console.log`, `console.info`, and `console.debug` to `process.stderr` at startup, never logs or echoes `_meta` lease/boot tokens in `content`, `stderr`, or errors, and halts `_meta.progressToken` heartbeats strictly before writing a `tools/call` response or processing `notifications/cancelled`.
- **Fast cold paths**: `hook-stop.ts` caps `stdin` reads at `64 KiB`, records bounded `<PLUGIN_DATA>/workspaces/<conversationId>.json` (`<= 128` entries, `7 d` TTL) with zero workspace imports, and skips loading `@hagency/subagent-core` unless `terminationReason === "USER_CANCELED"` and the daemon socket/pipe exists (interrupting `role === "subagent"` sessions only, never `side_chat`). `daemon-main.ts` defers importing `driver-acp` and `driver-codex` until first driver use.
- **Upstream `pretty-aui` recipes as Single Source of Truth**: `packages/panel-ui/` resolves `@pretty-aui/core`, `@pretty-aui/session`, and `pretty-aui` CLI from pinned tarballs in `packages/panel-ui/vendor/` (see [source provenance](../packages/panel-ui/vendor/PROVENANCE.md)) and manages `src/ui/` and `src/styles/` via explicit root recipes (`pretty-aui add session-panel session-organizer session-card workbench-shell workspace-picker directory-picker settings-dialog --overwrite`), enforcing both `pretty-aui diff <roots...> --check` and exact managed-file set equality. `esbuild` (`scripts/build-ui.mjs`) compiles self-contained `card.html`, `viewer.html`, and `workbench.html` with shared `theme-bridge.css`, embedded license notices, and zero external runtime assets.
- **No wrapper subagents**: `agy-extra-harness` operates via direct MCP invocation plus the `extra-agents` delegation skill (while Extra Harness / Extra Side Chat runs purely out-of-band via app-only `open_side_chat` and `agx` / `side-extra` / `side-entry.mjs`). `scripts/validate-agy-plugins.mjs` asserts that no `agents/` directory exists alongside `agy plugin validate --strict`.
- **Boundary-only validation & explicit persistence ownership**: Untrusted wire/file inputs are validated once at transport/config boundaries into typed domain structures (`OpaqueCallerPrincipal`). Persistence is partitioned by single-writer directory owner: the daemon's `RetainedTranscriptStore` is the sole writer/evictor for `<persistDir>/transcripts-s2/<sessionId>/{session.json,log.jsonl}` and `<stateDir>/attachments/<sessionId>/` alongside `<persistDir>/native-privacy-tombstones-s1.jsonl` (protecting live sessions from eviction and sweeping strictly older inactive `transcripts-s<N>` schemas after durable tombstone transfer while leaving newer or unrecognized stores untouched); `wait-cli.ts` reads single-session retained logs strictly read-only without running eviction and streams bounded `<pluginDataDir>/wait-outputs/output-*.txt` (`24 h` TTL evaluated on every spill for owned filenames only); `WorkspaceRegistryStore` owns `<pluginDataDir>/workspaces-registry.json`; `hook-stop.ts` writes best-effort `<pluginDataDir>/workspaces/<conversationId>.json` isolated from `interruptByOwner`; and `daemon-main.ts` / `DaemonClient` own `<stateDir>/daemon-v2.startup.log`.

## Build, test, stage, and validate

Requires Node.js `>= 22.12` (or `^20.19.0`) and `pnpm`. Default test runs isolate `HOME`, `USERPROFILE`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, `XDG_RUNTIME_DIR`, `TMPDIR`, `LOCALAPPDATA`, and `PLUGIN_DATA`.

```sh
cd tools/harness-plugins
pnpm install
pnpm --filter @hagency/subagent-panel-ui exec pretty-aui diff session-panel session-organizer session-card workbench-shell workspace-picker directory-picker settings-dialog --check
pnpm run typecheck
pnpm test                    # Builds UI + TS and runs Vitest in isolated temp directories
pnpm run test:panel-browser  # Headless Chromium behavioral, lease, a11y, responsive, and multi-theme tests on built HTML
pnpm run build               # Atomically stages locked runtime into plugins/agy-extra-harness
pnpm run validate:agy        # Verifies zero agents/ dir and runs `agy plugin validate --strict`
```

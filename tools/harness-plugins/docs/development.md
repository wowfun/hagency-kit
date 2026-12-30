# Development

[Plugin guide](../README.md) | [Architecture](architecture.md) | [Configuration](configuration.md) | [MCP tools](mcp-tools.md) | [Drivers](drivers.md) | [Troubleshooting](troubleshooting.md)

## Runtime and filesystem invariants

- **Stdio purity, zero-token logging & cancellation-safe progress**: `mcp-server.ts` redirects `console.log`, `console.info`, and `console.debug` to `process.stderr` at startup, never logs or echoes `_meta` lease/boot tokens in `content`, `stderr`, or errors, and halts `_meta.progressToken` heartbeats strictly before writing a `tools/call` response or processing `notifications/cancelled`.
- **Codex lifecycle**: Trusted `SessionStart` and workbench `PreToolUse` hooks record the current workspace and transcript reference. A Codex event without a transcript path invalidates any earlier seed source. Only `Interrupt` requests owner cancellation. Hooks never start the daemon. See [Codex hooks](https://learn.chatgpt.com/docs/hooks) for trust and transcript availability.

- **Fast cold paths**: `hook-stop.ts` caps `stdin` reads at `64 KiB`, records bounded `<PLUGIN_DATA>/workspaces/<conversationId>.json` (`<= 128` entries, `7 d` TTL) with zero workspace imports, and skips loading `@hagency/extra-core` unless `terminationReason === "USER_CANCELED"` and the daemon socket/pipe exists (interrupting `role === "subagent"` sessions only, never `side_chat`). `daemon-main.ts` defers importing `@hagency/driver-acp` and `@hagency/driver-codex` until first driver use.
- **Upstream `pretty-aui` recipes as Single Source of Truth**: `packages/panel-ui/` resolves `@pretty-aui/core`, `@pretty-aui/session`, and `pretty-aui` CLI from pinned tarballs in `packages/panel-ui/vendor/` (see [source provenance](../../../packages/panel-ui/vendor/PROVENANCE.md)) and manages `src/ui/` and `src/styles/` via explicit root recipes in [`packages/panel-ui/pretty-aui.json`](../../../packages/panel-ui/pretty-aui.json) (`pnpm --filter @hagency/extra-panel-ui run ui:sync`), enforcing both `pretty-aui diff <roots...> --check` (`pnpm run ui:check`) and exact managed-file set equality. The recipes support being mounted inside a host ShadowRoot: overlays resolve their mount root from the trigger instead of the document body. `esbuild` (`scripts/build-ui.mjs`) compiles self-contained `card.html`, `viewer.html`, and `workbench.html` with shared `theme-bridge.css`, embedded license notices, and zero external runtime assets. The DSH bundle is built from the same `panel-ui` source by `packages/host-dsh/scripts/build-client.mjs`; its ShadowRoot CSS and DSH token bridge are DSH-specific and live in `packages/host-dsh/client-src/`.
- **No wrapper subagents**: `agy-extra-harness` operates via direct MCP invocation plus the `extra-agents` delegation skill (while Extra Harness / Extra Side Chat runs purely out-of-band via app-only `open_side_chat` and `agx` / `side-extra` / `side-entry.mjs`). `scripts/validate-plugins.mjs` asserts that no `agents/` directory exists alongside `agy plugin validate --strict`.
- **Boundary-only validation & explicit persistence ownership**: Untrusted wire/file inputs are validated once at transport/config boundaries into typed domain structures (`OpaqueCallerPrincipal` and `ResolvedCallerScope`). Persistence is guarded by cross-protocol `<persistDir>/store-writer.lock` and partitioned by single-writer directory owner: the daemon's `RetainedTranscriptStore` is the sole writer/evictor for `<persistDir>/transcripts-s2/<sessionId>/{session.json,log.jsonl}` and `<stateDir>/attachments/<sessionId>/` alongside `<persistDir>/native-privacy-tombstones-s1.jsonl` (protecting live sessions from eviction and sweeping strictly older inactive `transcripts-s<N>` schemas after durable tombstone transfer while leaving newer or unrecognized stores untouched); when a newer plugin connects to an older `runtimeBuildId` daemon, `daemon.beginDrain` rejects new sessions with `DAEMON_DRAINING` and triggers zero-delay handover exit as soon as active turns finish; `wait-cli.ts` reads single-session retained logs strictly read-only without running eviction and streams bounded `<pluginDataDir>/wait-outputs/output-*.txt` (`24 h` TTL evaluated on every spill for owned filenames only); `WorkspaceRegistryStore` owns `<pluginDataDir>/workspaces-registry.json`; `hook-stop.ts` writes best-effort `<pluginDataDir>/workspaces/<conversationId>.json` isolated from `interruptByOwner`; and `daemon-main.ts` / `DaemonClient` own `<stateDir>/daemon-v2.startup.log`.

## Build, test, stage, and validate

Requires Node.js `>= 22.12` (or `^20.19.0`) and `pnpm`. For the headless browser suite (`pnpm run test:panel-browser`), install Chromium once via `npx playwright-core install chromium`. Default test runs isolate `HOME`, `USERPROFILE`, `XDG_CONFIG_HOME`, `XDG_STATE_HOME`, `XDG_RUNTIME_DIR`, `TMPDIR`, `LOCALAPPDATA`, `CODEX_HOME`, and `PLUGIN_DATA`.

```sh
# From the hagency-kit repository root
pnpm install
pnpm run build:public
pnpm run ui:check
pnpm run typecheck
pnpm test                    # Builds the UI, TypeScript and DSH client, then runs Vitest in isolated temp directories
pnpm run test:panel-browser  # Headless Chromium behavioral, lease, a11y, responsive, and multi-theme tests on built HTML
pnpm run build:dsh-client    # Builds the browser module that DSH loads; staged with the DSH plugin
pnpm run build               # Builds once and stages all plugins. Use stage:agy, stage:codex, or stage:dsh for one host.
pnpm run validate            # Host-specific manifests and staged entrypoints, including agy strict validation
pnpm run check:packages      # Public package closure, .d.ts purity, standalone consumer compile, and AST scans
```

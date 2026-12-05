# Protocol drivers and target harnesses

[Plugin guide](../README.md) | [Architecture](architecture.md) | [Configuration](configuration.md) | [MCP tools](mcp-tools.md) | [Development](development.md)

`tools/harness-plugins/` prioritizes the [Agent Client Protocol (ACP)](https://agentclientprotocol.com) whenever a target harness speaks ACP natively (`@hagency/subagent-driver-acp`), and wraps native CLI app-server protocols directly when ACP is absent or incomplete (`@hagency/subagent-driver-codex`).

## ACP driver (`@hagency/subagent-driver-acp`)

### Built-in target presets

`list_targets` probes all presets and custom `acp.targets` concurrently (cached for `2 min` per environment, preferring the highest `--version` within a `3 s` budget when multiple executables exist in the same runtime):

| Preset ID | Launch command | Static spawn isolation & target behavior |
| --- | --- | --- |
| `agy` | `agy acp --stdio` | Injects `AGY_CLI_DISABLE_AUTO_UPDATE=true`; `full-access` adds `--dangerously-skip-permissions`, lower tiers pass `--sandbox`. Maps modes `'plan'`/`'read-only'`, `'default'`, `'accept-edits'`, and `'auto'`. Defers turn completion while non-daemon tools remain open (`15 s` quiet-stream cap, ignoring `IsDaemon` & `schedule`) and promotes unquoted trailing `⚠ agent executor error`, `failed to construct executor`, `Agent execution error`, or `Fatal error executing turn` CLI diagnostics to failed turns. |
| `dsh` | `dsh --profile acp` | Injects `DSH_PERMISSION_MODE` per tier (`read-only`, `workspace-write`, `danger-full-access`); preserves `$DSH_HOME` & `$DSH_AGENTS_HOME`. Joins split `session/update` (`tool_call`) metadata with bare `toolCallId` permission prompts and resolves grouped JSON-tuple `model` and dynamic `reasoning_effort` (`thought_level`) options. |
| `opencode` | `opencode acp` | Injects `OPENCODE_PERMISSION` JSON per tier (`read-only`, `ask`, `full-access`). Pairs `qN` + `qN_custom` free-text elicitation fields when round-trip lossless. |
| `codex-acp` | `codex-acp` | Dynamic mode negotiation (`read-only`, `workspace-write`, `agent`, `agent-full-access`); supports `_session/steering`. |
| `gemini` | `gemini --experimental-acp` | Dynamic mode negotiation (`plan`, `default`, `auto_edit`, `yolo`). |

Custom targets defined under `acp.targets.<id>` in [harness-plugins.json](configuration.md) or `${PLUGIN_DATA}/config.json` participate alongside built-in presets.

### Wire tolerance, live option sync, and permission guards

- **Tolerant NDJSON stream (`createTolerantAcpStream`)**: Strips non-JSON startup banners before `{`, handles `\r\n` framing across WSL->Windows pipes, and normalizes safe-integer string JSON-RPC IDs (`"42"` -> `42`).
- **Live `configOptions` synchronization**: Refreshes `controls` (`mode`, `model`, `thought_level`) from `session/new`, every `session/set_config_option` response, and unsolicited `sessionUpdate: "config_option_update"` notifications. Multi-option changes apply transactionally (`mode` -> refresh -> `model` -> refresh -> validate & apply `effort`); if a narrower mode cannot be confirmed, the handle is retired before admitting work.
- **Full-bridge Chooser Guard**: Whenever an ACP permission request offers multiple `allow_once` options or any `choice` option, `requiresExplicitSelection: true` is enforced across auto-approval, generic `approved`, and `rememberedScopes`, requiring an explicit `decision="selected"` with `optionId`.
- **Verified `rawInput` containment & cooperative close**: `extractVerifiedTargetScope` validates structured `rawInput` + `locations` against canonical workspace roots. When `sessionCapabilities.close` is advertised, `close()` sends a bounded `session/close` (`1.5 s`) before `proc.dispose()` reaps the process tree.
- **Catalog discovery (`probeCatalog`)**: Passively records observed `configOptions` into `CatalogCacheStore` (partitioned by non-secret target/profile/home hash) on real session opens, and executes bounded active `session/new` -> `close` probes **only** when explicitly requested via `app_probe_catalog`.

## Codex driver (`@hagency/subagent-driver-codex`)

`driver-codex` drives `codex app-server --stdio` directly over bidirectional JSON-RPC 2.0 (`CodexJsonRpcPeer`) without requiring an external wrapper binary.

### Dual WSL + Windows discovery and interop

1. **Candidate resolution (`discoverCodexCandidatesAsync`)**: Scans configured overrides (`codex.command` / `codex.commands.posix` / `codex.commands.windows`), `PATH` + common user install roots (`~/.local/bin`, `~/.cargo/bin`, npm/pnpm/scoop/AppData — preferring the highest `--version` within a `3 s` budget when multiple `codex` executables exist in the same runtime, or falling back to the first match), and VS Code / Cursor / Antigravity `openai.chatgpt-*` extension binaries (sorted by version descending) across both the host OS and (when inside WSL) the **current Windows account** (`%USERPROFILE%`, never scanning other users under `/mnt/c/Users/*`).
2. **Same-environment priority with automatic fallback**: Under `runtime="auto"`, WSL prefers a Linux/WSL `codex` binary when both exist and falls back seamlessly to Windows `codex.exe` when only Windows has Codex installed, bridging `CODEX_HOME`, `OPENAI_API_KEY`, proxy variables, and custom `codex.env` via `WSLENV` (`/p` for paths, `/w` for plain values).
   - On `WSL -> Windows`, inherited loopback proxies (`127.0.0.1`, `localhost`, `::1`, `[::1]`) are stripped so WSL-local proxy ports do not invalidate Windows elevated firewall markers or break NAT routing, while non-loopback corporate proxies, `NO_PROXY`, and explicit `codex.env` entries are preserved.
3. **Lock-free SQLite contention retry**: Concurrent `codex app-server` cold starts run in parallel; if startup hits transient `CODEX_HOME` SQLite lock contention (`database is locked` / `sqlite_busy` / `failed to initialize state runtime`), `retryCodexStartupOnSqliteContention` retries up to 3 times with jittered backoff without retrying permanent corruption errors.

### Native sandbox mapping and reverse RPCs

Every `thread/start` (`ephemeral: true`) and `turn/start` maps `permissionTier` directly onto Codex's native OS sandbox and approval policy:

| `permissionTier` | Codex `sandboxPolicy` | Codex `approvalPolicy` |
| --- | --- | --- |
| `read-only` | `{ type: "readOnly", networkAccess: false }` | `"on-request"` |
| `workspace-write` | `{ type: "workspaceWrite", writableRoots: [cwd, ...additionalDirectories], networkAccess: false, readOnlyAccess: { type: "fullAccess" } }` | `"on-request"` |
| `auto-review` | Same `workspaceWrite` sandbox as `workspace-write` | `"on-request"` |
| `full-access` | `{ type: "dangerFullAccess" }` | `"never"` |

Reverse server->client JSON-RPC requests from `codex app-server` are bridged into `SessionPool` (`requires_action` -> `respond`):

- `item/commandExecution/requestApproval` (`accept`, `acceptForSession`, `decline`, `cancel`; session-remembered grants cover the full `kind` + `cwd` + `command` + `environmentId` + `networkApprovalContext` + `additionalPermissions` tuple when no policy amendments are requested)
- `item/fileChange/requestApproval` (auto-approved when verified `grantRoot` stays within workspace under `workspace-write`+)
- `item/permissions/requestApproval` (consults live `sink.getMaxPermissionTier()` to auto-deny under `read-only` ceilings; `full-access` grants `scope: "turn"` so later downgrades remain available unless `scope: "session"` is explicitly chosen; legacy v1 `execCommandApproval` / `applyPatchApproval` are rejected)
- `item/tool/requestUserInput` (`isSecret: true` questions are declined automatically without entering chat history)
- `mcpServer/elicitation/request` (`accept` with typed `content`, `decline`, or `cancel`)

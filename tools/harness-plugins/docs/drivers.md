# Protocol drivers and target harnesses

[Plugin guide](../README.md) | [Architecture](architecture.md) | [Configuration](configuration.md) | [MCP tools](mcp-tools.md) | [Development](development.md)

`tools/harness-plugins/` drives [Agent Client Protocol (ACP)](https://agentclientprotocol.com) targets natively through `@hagency/driver-acp` and drives OpenAI Codex directly over `codex app-server --stdio` through `@hagency/driver-codex`. Target discovery is cached per `HarnessRuntimeCache` instance and environment (`5 s` UI discovery cache invalidated on preference writes) and emits an environment-aware `catalogKey` (`agentId | binaryPath | runtime | homeDir | configScopeDigest`).

Codex target processes disable `codex-extra-harness@hagency-kit` for the child invocation to prevent recursive loading. Other plugins keep their configured state for delegated turns. Catalog probes disable plugins to avoid starting unrelated integrations during discovery.

## ACP driver (`@hagency/driver-acp`)

### Built-in target presets

| Agent ID | Launch command | Static spawn isolation & target behavior |
| --- | --- | --- |
| `agy` | `agy acp --stdio` | Injects `AGY_CLI_DISABLE_AUTO_UPDATE=true`; `full-access` adds `--dangerously-skip-permissions`, lower tiers pass `--sandbox`. Maps modes `'plan'`/`'read-only'`, `'default'`, `'accept-edits'`, and `'auto'`. Defers turn completion while non-daemon tools remain open (`15 s` quiet-stream cap) and promotes trailing executor error diagnostics to failed turns. |
| `dsh` | `dsh --profile acp` | Injects `DSH_PERMISSION_MODE` per tier (`read-only`, `workspace-write`, `danger-full-access`); preserves `$DSH_HOME` & `$DSH_AGENTS_HOME`. Joins split `session/update` (`tool_call`) metadata with bare `toolCallId` permission prompts and resolves grouped JSON-tuple `model` and dynamic `reasoning_effort` (`thought_level`) options. |
| `opencode` | `opencode acp` | Injects `OPENCODE_PERMISSION` JSON per tier (`read-only`, `ask`, `full-access`). On Windows runtimes, auto-detects Git for Windows (`<GitRoot>\bin\bash.exe`) for `OPENCODE_GIT_BASH_PATH` + `SHELL`. Pairs `qN` + `qN_custom` free-text elicitation fields cleanly. Negotiates `clientCapabilities._meta["opencode/child-session-updates"] = true`, projects `"opencode/session/child_update"` child status and nested tool calls under their launching `kind: "agent"` subagent call (`parentCallId`, keeping child prose inside the subagent's `outputSnapshot`), and holds the active turn open across outliving background subagents and post-`end_turn` parent synthesis steps. |
| `codex-acp` | `codex-acp` | Dynamic mode negotiation (`read-only`, `workspace-write`, `agent`, `agent-full-access`); supports `_session/steering`. |
| `gemini` | `gemini --experimental-acp` | Dynamic mode negotiation (`plan`, `default`, `auto_edit`, `yolo`). |

Custom targets defined under `acp.targets.<id>` (excluding the reserved ID `"codex"`) in [harness-plugins.json](configuration.md) or `${PLUGIN_DATA}/config.json` participate alongside built-in presets.

### Wire tolerance, live option sync, and permission guards

- **Tolerant NDJSON stream (`createTolerantAcpStream`)**: Strips non-JSON startup banners before `{`, handles `\r\n` framing across WSL->Windows pipes, and normalizes safe-integer string JSON-RPC IDs (`"42"` -> `42`).
- **Live `configOptions` & trajectory synchronization**: Advertises `elicitation` and `session.compaction` client capabilities on `initialize`, refreshes `controls` (`mode`, `model`, `thought_level`) from `session/new`, `session/set_config_option`, and `config_option_update`, and extracts `tool_call` text/diff previews into `outputSnapshot`.
- **Chooser Guard & `onApprovalRequest="deny"`**: Multi-option `allow_once` or `choice` permission requests enforce `requiresExplicitSelection: true`. Under `respond(decision="denied")` or `onApprovalRequest="deny"`, `reject_once` is selected when offered (never `reject_always`; falls back to `"cancelled"`), and elicitations resolve with `action: "cancel"`.
- **Native session discovery & `session/load` hydration**: Passive `configOptions` observations populate the daemon's in-memory `CatalogCache` under `catalogKey`; active `session/new` -> `close` probes run only on explicit `app_probe_catalog`. `session/list` runs only on explicit `inspect(action="native_sessions")` / `app_list_native_sessions` and is filtered against live sessions, `session.json` headers, and durable `NativePrivacyTombstones` before returning.

## Codex driver (`@hagency/driver-codex`, agent ID `"codex"`)

`driver-codex` drives `codex app-server --stdio` directly over bidirectional JSON-RPC 2.0 (`CodexJsonRpcPeer`).

### Dual WSL + Windows discovery, env hygiene, and sandbox backend

1. **Candidate resolution (`discoverCodexCandidatesAsync`)**: Scans configured `codex.commands.{posix,windows}`, `PATH`, WinGet packages, and VS Code / Cursor / Antigravity `openai.chatgpt-*` extension binaries across host OS and (inside WSL) `%USERPROFILE%`.
2. **Cross-OS `WSLENV`, proxy, and `CODEX_HOME` rules**: Preserves and `/w`-bridges loopback proxies on mirrored-networking WSL2 (stripping NAT-isolated WSL loopback proxies while preserving corporate proxies and `NO_PROXY`), and `/p`-bridges mounted Windows `CODEX_HOME` paths (`/mnt/c/.../.codex`).
3. **Windows sandbox backend (`codex.windowsSandbox`)**: Defaults to `"auto"` (`-c windows.sandbox="mxc"` on Windows 11 + Codex `>= 0.170.0` for sandboxed tiers, falling back cleanly away from headless UAC `"elevated"` prompts). Passes `-c notify=[]` when `codex.suppressNotify` is `true` and opts out of `turn/diff/updated`.
4. **Zero-ghost-session catalog probe (`probeCatalog`)**: Paginates `model/list` (`<= 10` pages / `512` models) into the daemon's in-memory `CatalogCache` and disposes without calling `thread/start`.

### Native sandbox mapping and reverse RPCs

| `permissionTier` | Codex `sandboxPolicy` | Codex wire `approvalPolicy` | `approvalsReviewer` |
| --- | --- | --- | --- |
| `read-only` | `{ type: "readOnly", networkAccess: false }` | `"on-request"` | `"user"` |
| `workspace-write` | `{ type: "workspaceWrite", writableRoots: [cwd, ...extra], networkAccess: false }` | `"on-request"` | `"user"` |
| `auto-review` | Same `workspaceWrite` policy | `"on-request"` | `"auto_review"` |
| `full-access` | `{ type: "dangerFullAccess" }` | `{ granular: { mcp_elicitations: true, request_permissions: false, rules: false, sandbox_approval: false, skill_approval: false } }` | *(omitted)* |

Because `codex app-server` threads are ephemeral per process, cold reopens and cross-agent switches onto `"codex"` open a fresh generation (`provenance: "fresh_handoff"`) and receive Portable Context Handoff automatically.

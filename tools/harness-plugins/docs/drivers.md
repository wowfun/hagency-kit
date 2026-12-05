# Protocol drivers and target harnesses

[Plugin guide](../README.md) | [Architecture](architecture.md) | [Configuration](configuration.md) | [MCP tools](mcp-tools.md) | [Development](development.md)

`tools/harness-plugins/` prioritizes the [Agent Client Protocol (ACP)](https://agentclientprotocol.com) whenever a target harness speaks ACP natively (`@hagency/subagent-driver-acp`), and wraps native CLI app-server protocols directly when ACP is absent or incomplete (`@hagency/subagent-driver-codex`).

## ACP driver (`@hagency/subagent-driver-acp`)

### Built-in target presets

`list_targets` probes all presets and custom `acp.targets` concurrently (cached for `2 min` per environment). When multiple same-named executables for a preset exist across `PATH` and user install roots in the same runtime environment, discovery compares `--version` concurrently within a `3 s` budget and prefers the highest version (falling back to the first matching executable on timeout, version tie, or unparseable output):

| Preset ID | Launch command | Static spawn isolation | Notes |
| --- | --- | --- | --- |
| `agy` | `agy acp --stdio` | `full-access` adds `--dangerously-skip-permissions`; lower tiers pass `--sandbox` (terminal restrictions) | Antigravity CLI native ACP server. Requires advertised ACP `plan`/`read-only` mode at `read-only`; cross-bucket `resume` transitions (`full-access` <-> lower tiers) require a new session. |
| `dsh` | `dsh --profile acp` | Injects `DSH_PERMISSION_MODE` per tier (`read-only`, `workspace-write`, `danger-full-access`); preserves `$DSH_HOME` & `$DSH_AGENTS_HOME` | DeepSeek Harness ACP profile. Cross-bucket `resume` transitions require a new session; joins split `session/update` (`tool_call`) metadata with bare `toolCallId` permission prompts and resolves advertised `model` config choices. |
| `opencode` | `opencode acp` | Injects `OPENCODE_PERMISSION` JSON per tier (`read-only`, `workspace`, `full-access`) | OpenCode CLI (native POSIX or WSL->Windows `opencode.cmd` via `WSLENV`). Cross-bucket `resume` transitions are rejected cleanly without killing the session. |
| `codex-acp` | `codex-acp` | Dynamic mode negotiation | Optional community ACP wrapper around Codex; supports `_session/steering`. |
| `gemini` | `gemini --experimental-acp` | Dynamic mode negotiation | Gemini CLI experimental ACP mode (`--acp` on newer builds via custom profile if needed). |

Custom targets defined under `acp.targets.<id>` in `~/.config/hagency/subagents.json` or `${PLUGIN_DATA}/config.json` participate alongside built-in presets.

### Wire tolerance and runtime mode enforcement

- **Tolerant NDJSON stream (`createTolerantAcpStream`)**: Strips non-JSON startup banners or log lines before `{`, handles `\r\n` framing across WSL->Windows pipes, and normalizes safe-integer string JSON-RPC IDs (`"42"` -> `42`) expected by `@agentclientprotocol/sdk`.
- **Negotiated setup capabilities & model resolution**: Checks `agentCapabilities.sessionCapabilities?.additionalDirectories` before forwarding `additionalDirectories` to `session/new` (failing fast with a precise diagnostic when unsupported), and resolves `model` against advertised `configOptions` choices by exact opaque `value`, unambiguous `provider/model`, or unambiguous display `name`.
- **Fail-closed `read-only` & cancellation safety**: On `session/new` and per-turn `resume` tier changes, `driver-acp` switches native ACP modes via `session/set_mode` or `session/set_config_option` (`10 s` timeout). If a turn is cancelled while a mode switch RPC is still pending, the handle waits for a known mode outcome within the cancel grace window or retires the subprocess so an indeterminate mode state is never reused.
- **Bounded `16 MiB` turn output capture**: Streams up to `16 MiB` of answer text into `SessionPool` for full paging; if an agent exceeds `16 MiB` in a single turn, `driver-acp` records an explicit truncation `diagnostic` and marker rather than silently reporting a partial answer as complete.
- **Verified `rawInput` permission evaluation**: When a peer sends `session/request_permission`, `extractVerifiedTargetScope` inspects structured `rawInput` fields — rejecting ambiguous command/patch keys even if `kind === "think"` — preserves directional `source -> destination` roles on `move` grants, and checks every path + display `locations` entry against allowed workspace roots after checked WSL/Windows path translation. Auto-approval selects **only** `allow_once` options.
- **Advisory vs. kernel boundary**: Unless the child ACP harness enforces its own OS sandbox or native `plan` mode, client-side `requestPermission` filtering acts as defense-in-depth over structured tool metadata rather than an OS kernel sandbox.
- **Live steering (`_session/steering`)**: Enabled only when `initialize` advertises `_meta.steering.supported === true` (top-level or under `agentCapabilities._meta`). Sends `_session/steering` with `_meta: { steering: { idleBehavior: "promptRequired" } }` so late steers never accidentally start an unintended turn after completion.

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

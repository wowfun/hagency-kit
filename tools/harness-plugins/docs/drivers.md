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

`driver-codex` drives `codex app-server --stdio` directly over bidirectional JSON-RPC 2.0 (`CodexJsonRpcPeer`).

### Dual WSL + Windows discovery, env hygiene, and sandbox backend

1. **Candidate resolution (`discoverCodexCandidatesAsync`)**: Scans configured overrides, `PATH` + user install roots (including `%LOCALAPPDATA%\Microsoft\WinGet\Packages\*\codex.exe`), and VS Code / Cursor / Antigravity `openai.chatgpt-*` extension binaries across host OS and (inside WSL) the current Windows account (`%USERPROFILE%`).
2. **Cross-OS `WSLENV`, proxy, and `CODEX_HOME` rules**:
   - On `WSL -> Windows`, inherited loopback proxies (`127.0.0.1`, `localhost`, `::1`, `[::1]`) are stripped so WSL-local proxy ports do not invalidate Windows elevated firewall markers or break NAT routing, while non-loopback corporate proxies, `NO_PROXY`, and explicit `codex.env` entries are preserved.
   - Mounted Windows `CODEX_HOME` paths (`/mnt/c/.../.codex`) are preserved and `/p`-bridged via `WSLENV`, whereas unmounted Linux-local caller `CODEX_HOME` paths (`/home/.../.codex`) are ignored during automatic WSL->Windows fallback unless set explicitly in `codex.env`.
3. **Windows sandbox backend (`codex.windowsSandbox`)**:
   - Defaults to `"auto"`: on Windows 11 (`build >= 22000`) + Codex `>= 0.170.0` under sandboxed tiers (`!= "full-access"`), launches with `-c windows.sandbox="mxc"` (retrying once with `"unelevated"` if startup rejects the flag before `initialize`), queries `config/read`, `configRequirements/read`, and `windowsSandbox/readiness`, fails closed on managed-policy refusals, and falls back away from `"elevated"` when readiness is `notConfigured` / `updateRequired` so headless `--stdio` never triggers OS UAC dialogs.
   - Passes `-c notify=[]` when `codex.suppressNotify` is `true` (default) and `-c thread_unload_delay_secs=0` on Codex `>= 0.154.0`; sends `optOutNotificationMethods: ["turn/diff/updated"]` on `initialize` and `thread/unsubscribe` before closing warm handles.
4. **Zero-ghost-session catalog probe (`probeCatalog`)**: Spawns `codex` with `["-c", "approval_policy=never", "-c", "features.plugins=false", "app-server", "--stdio"]`, paginates `model/list` (`<= 10` pages / `512` models), caches non-hidden models and `supportedReasoningEfforts` in `CatalogCacheStore`, and disposes the process without calling `thread/start`.

### Native sandbox mapping, correlation, and reverse RPCs

| `permissionTier` | Codex `sandboxPolicy` | Codex `approvalPolicy` | `approvalsReviewer` |
| --- | --- | --- | --- |
| `read-only` | `{ type: "readOnly", networkAccess: false }` | `"on-request"` | `"user"` |
| `workspace-write` | `{ type: "workspaceWrite", writableRoots: [cwd, ...extra], networkAccess: false }` | `"on-request"` | `"user"` |
| `auto-review` | Same `workspaceWrite` policy | `"on-request"` | `"auto_review"` |
| `full-access` | `{ type: "dangerFullAccess" }` | `{ granular: { mcp_elicitations: true, request_permissions: false, rules: false, sandbox_approval: false, skill_approval: false } }` | *(omitted)* |

- **Turn & request correlation**: `turn/started` and `turn/completed` correlate on `params.turn.id`; `item/*` and `turn/plan/updated` correlate on `params.turnId` (with bounded pre-ack buffering `<= 64` frames / `<= 256 KiB` / `5 s` and `retiredTurnIds` filtering). `CodexJsonRpcPeer` maps native JSON-RPC `reqId <-> bridgeRequestId` so `serverRequest/resolved` revokes only the matching pending request, and awaits bounded `stdout` EOF drain (`250 ms`) on process exit before failing an active turn.
- **Turn-scoped terminal cleanup**: Tracks `commandExecution` `processId`s started during the active turn and calls `thread/backgroundTerminals/terminate` per `processId` on `interrupt`, leaving earlier turns' terminals untouched.
- **Reverse RPCs & amendment polarity**:
  - `item/commandExecution/requestApproval` & `item/fileChange/requestApproval`: Volatile keys (`startedAtMs`, `reason`, `commandActions`, etc.) are allowed without invalidating `scopeKey`, while permission-bearing fields (`kind === "command"`, `cwd`, `command`, `environmentId`, `networkApprovalContext`, `additionalPermissions`, verified `grantRoot`) define the exact remembered scope. `acceptWithExecpolicyAmendment` maps to `allow_always`; `applyNetworkPolicyAmendment` maps `action === "allow"` to `allow_always` and `action === "deny"` to `reject_always`. Under `full-access`, residual dangerous-command prompts auto-accept only when no managed override, `networkApprovalContext`, or network amendment is present.
  - `item/permissions/requestApproval`: Includes canonical `cwd` + `permissions` + `environmentId` in `scopeKey` and auto-denies under `read-only` ceilings.
  - `item/tool/requestUserInput` & async advisories: Secret questions (`isSecret: true`) auto-decline; `agentMessage` items with `delivery === "async"` or `phase === "commentary"` emit timeline events without blocking `requires_action` or overwriting `final_answer`.
  - `mcpServer/elicitation/request` & unsupported reverse RPCs: URL-mode (`mode === "url"`) elicitations default to `"cancel"`; `item/tool/call` returns `{ contentItems: [], success: false }`, and `account/chatgptAuthTokens/refresh` / `attestation/generate` fail fast with `-32001`.

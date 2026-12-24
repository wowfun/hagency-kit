# MCP tools and session lifecycle

[Plugin guide](../README.md) | [Architecture](architecture.md) | [Configuration](configuration.md) | [Drivers](drivers.md) | [Troubleshooting](troubleshooting.md)

**`agy-extra-harness`** registers one MCP server **`ext`** (tool prefix `agy-extra-harness_ext`, keeping every `mcp_agy-extra-harness_ext_<tool>` identifier `<= 56` characters, within Antigravity's `64`-character limit). Tool registration adapts to whether the host negotiates `capabilities.extensions["io.modelcontextprotocol/ui"]` (`uiNegotiated`).

## Subagent delegation tools (`role: "subagent"`, always registered)

| Tool | Mounts Card? | Required arguments | Optional arguments | Purpose & wait defaults |
| --- | :---: | --- | --- | --- |
| `run` | Yes *(GUI)* | `cwd`, and (`prompt` or `promptFile`) | `agent`, `prompt`, `promptFile`, `resumeNativeSessionId`, `name`, `label`, `intent` (`"review"` \| `"task"`), `additionalDirectories`, `runtime`, `permissionTier`, `onApprovalRequest` (`"ask"` \| `"deny"`), `keepOpen` (`false`), `model`, `effort`, `waitMs`, `clientRequestId` | Open a pooled `subagent` session on `"codex"` or any ACP target (using `subagent` overrides over `global` defaults) and start `turn-1`. `intent="review"` sets permanent `reviewLocked: true`. Emits a `card` `launchTicket` (`<= 2 KiB` bootstrap) on GUI hosts. |
| `send` | Yes *(GUI)* | `sessionId`, and (`prompt` or `promptFile`) | `agent`, `prompt`, `promptFile`, `permissionTier`, `onApprovalRequest` (`"ask"` \| `"deny"`), `keepOpen` (`true`), `model`, `effort`, `waitMs`, `clientRequestId` | Continue an `idle` or retained `subagent` session, optionally switching `agent` via Portable Context Handoff. |
| `steer` | No | `sessionId`, `message` | `expectedTurnId` | Inject mid-turn guidance into a `running` `subagent` turn. |
| `wait` | No | `sessionId` | `turnId`, `waitMs` | Wait up to `waitMs` (`90000 ms` default, `150000 ms` max) for an active `subagent` turn to reach `settled` or `requires_action`. |
| `respond` | No | `sessionId`, `decision`, and (`requestId` or `requestIds`) | `optionId`, `rememberForSession`, `answers`, `waitMs` | Idempotently resolve pending approval/question/elicitation requests on a `subagent` session in `requires_action`. |
| `inspect` | No | `action` (`"agents"` \| `"sessions"` \| `"native_sessions"` \| `"output"` \| `"request"`) | `cwd`, `agent`, `cursor`, `includeClosed` (`true`), `sessionId`, `turnId`, `requestId`, `offset`, `limit` | Read-only discovery and output paging for caller-authorized `subagent` sessions (`side_chat` and tombstoned native sessions are filtered out before projection). |
| `cancel` | No | `sessionId` | `scope` (`"session"` \| `"turn"`, default `"session"`) | Terminate a `subagent` subprocess tree (`"session"`) or interrupt the active turn (`"turn"`, `5 s` grace). |

## GUI MCP Apps resources & `visibility: ["app"]` tools (`uiNegotiated === true`)

### 1. Three isolated UI resources & entrypoints

- **`open_side_chat` / `open_files`** (`ui://extra/workbench.html`, `visibility: ["app"]`):
  - Declares `{ type: "global", title: "Extra Harness" }` (left sidebar full-page 3-column workbench), `{ type: "aux_pane", title: "Extra Side Chat", hideFloatingComposer: true }` (side-pane compact chat), and `open_files` (`{ type: "aux_pane", title: "Extra Files", hideFloatingComposer: true }`, booting directly into the workspace's Files surface / pinned file tabs).
  - Returns only `{ mode: "boot", launchTicket, initialView?, protocolVersion: 2 }` (`0` sensitive data until two-legged `app_activate_view` completes).
- **`view_transcript`** (`ui://extra/viewer.html`, `visibility: ["app"]`):
  - Declares `{ type: "file", title: "Extra Subagent Transcript", patterns: ["*.extra-agent"], extensions: [".extra-agent"] }` and returns `{ mode: "transcript_boot", launchTicket, uri?, sessionId?, protocolVersion: 2 }`.
- **Inline Session Card** (`ui://extra/card.html`, attached to `run` / `send`):
  - Activates a `card_scoped` lease bound strictly to the turn's `sessionId`.

### 2. App-only RPC inventory (all require `arguments.__viewAuth.leaseToken` after activation, stripped at ingress)

| Category | Tools | Lease scope & contract |
| --- | --- | --- |
| **Activation (1)** | `app_activate_view` | Exchanges `arguments.__viewAuth` `(bootNonce, launchTicket, hostSurfaceCaps)` (or `_meta["extra.hagency/activate"]` on direct SEP-1865 transports) for a scoped lease (`workbench`, `session_scoped`, `readonly_viewer`, or `card_scoped`) and initial view snapshot (`entrypoint: "global" \| "aux_pane" \| "viewer" \| "card"`, `stateRevision`). |
| **Workbench & seed queries (3)** | `app_get_workbench_state`, `app_query_workbench_sessions`, `app_preview_context_seed` | `workbench` only. Returns `stateRevision`, `workspaceGroups` with keyset cursors `(pinned, updatedAt, sessionId)` (including `subagent` sessions by default unless `includeSubagents: false`), unpaginated authorized `pinnedSessions` and `pinnedFiles`, and reference-only `main_chat` / `peer_session` context seed digests (`<= 20 KiB`, zero tool output). |
| **Directory & workspaces (4)** | `app_list_directory`, `app_create_directory`, `app_register_workspace`, `app_remove_workspace` | `workbench` only. Read-only lazy directory listing (`<= 500` entries + `truncated`), TOCTOU-hardened single-segment child mkdir, realpath-validated registration (never creates dirs implicitly), and `Hide from list` removal. |
| **Workspace files & pins (9)** | `app_list_workspace_directory`, `app_read_workspace_file`, `app_write_workspace_file`, `app_create_workspace_file`, `app_create_workspace_directory`, `app_rename_workspace_entry`, `app_reveal_in_file_manager`, `app_delete_workspace_entry`, `app_update_pinned_file` | `workbench` only (denied for `mcp_model`, `direct_cli`, `session_scoped`, `card_scoped`, and `readonly_viewer`). Enforces the shared authorized workspace predicate (non-hidden registered, default, readable-session, or recent hook-discovered workspaces; pinning durably anchors the workspace in the registry) and ancestor-chain serialized locks (`35 s` timeout). Supports [link-aware](#workspace-links) directory listing (`<= 1,000` entries), UTF-8/`\r\n`-safe paged reading with `expectedVersion` and bounded binary preview (`<= 4 MiB`), atomic TOCTOU-checked `expectedSha256` plain-text write-back (`<= 1 MiB`), contained file/folder creation, rename/move (rewriting pinned prefixes), OS file-manager reveal, platform-aware deletion (Windows Recycle Bin when `permanent: false`; recursive permanent deletion when `permanent: true`, required on WSL/Linux), and durable `<pluginDataDir>/pinned-files.json` pinning (`<= 128` entries). |
| **Preferences, catalog & native ACP (4)** | `app_set_global_preferences`, `app_probe_catalog`, `app_list_native_sessions`, `app_import_native_session` | `workbench` (`app_probe_catalog` also allowed for `session_scoped`; `readonly_viewer` uses stored summary badges without probing). `app_set_global_preferences` writes `globalLayer` (top-level `global` fields or `subagent` overrides) and returns the refreshed `WorkbenchPanelSnapshot`. |
| **Transcript paging, long-poll & focus (3)** | `app_read_transcript`, `app_read_turn_output`, `app_focus_transcript` | Allowed on authorized target session (`card_scoped` restricted to `scope="card"` + `app_focus_transcript`; `readonly_viewer` restricted to `app_read_transcript` and `app_read_turn_output` on `boundSessionId`, with `commands` stripped). `app_read_transcript` supports structured `knownBaseline` (`turnsOmitted` fast path) and isolated `waitMs` (`<= 2500 ms`) long-poll waiters (`24 ms` delta batching, `0 ms` state/approval wake) that never suppress subagent `needsConversationWake`. |
| **Composer & Files discovery (2)** | `app_search_workspace_files`, `app_list_slash_items` | `workbench` and interactive `session_scoped` only (denied for `readonly_viewer` and `card_scoped`). `workbench` leases may supply profile-isolated `{ includeHidden, respectGitignore, excludeRules }` filters and `limit <= 200`; `session_scoped` derives `cwd` from authorized interactive `boundSessionId`, rejects non-default filter overrides, clamps `limit` to `<= 48`, and excludes user-home global skills. Rejects filesystem roots (`/` and `C:\`) and out-of-root symlinks via `realpath`. |
| **Mutations & turn actions (6)** | `app_send_session_message`, `app_set_session_choices`, `app_respond_session`, `app_session_action`, `app_update_session_metadata`, `app_delete_session` | `app_send_session_message` atomically creates a `side_chat` on Turn 1 when `sessionId` is omitted (verifying `submissionId`, explicit draft choices, and `contextSeed` digest, cleaning staged attachments on error) or sends/steers an existing session, returning an inline `transcript` delta/snapshot alongside `session` to avoid a sequential `app_read_transcript` round-trip (`app_respond_session` likewise returns an inline `transcript` delta). `app_set_session_choices` requires `expectedRevision` on non-`reviewLocked` `side_chat`. `app_session_action` handles `interrupt`, `close` (`side_chat` only), `ack_wake` (live `_meta` owner === `delegationOwnerId` only), and `dismiss_stale_wake`. |

### Workspace links

The workbench follows POSIX symlinks and Windows junctions from an authorized workspace, one directory at a time. Links never register another workspace. Search, composer completion and other callers retain their existing scope. Filesystem roots, traversal inputs and ancestor cycles are rejected.

- Directory listings return logical `relativePath` and `absolutePath`. Entries and reads keep the logical `relativePath`. An in-workspace alias also supplies `canonicalRelativePath` when different. Breadcrumbs, path copying, relative Markdown navigation and preview type use the logical name.
- A path that crosses the workspace boundary keeps `readOnly: true` for every descendant, even if a subsequent link points back inside. A lock marks these rows. External previews cannot be pinned, revealed in the host file manager or modified through file tools.
- Link entries report `linkState` (`resolved`, `broken`, `cycle` or `unavailable`) and `canUnlink`. Read and directory access are checked when opening the entry. Only a link in a writable parent can be removed with a confirmed permanent delete using `linkOnly: true`. A changed entry returns `CONFLICT_FILE_MODIFIED`. Removal never deletes the target.
- File and directory aliases inside the workspace share the target’s editor and pin identity. Writes via either alias atomically update the contained regular file and preserve the link. Removing an alias leaves the editor and unsaved changes intact, with breadcrumbs pointing to the surviving file. Removing the actual file prompts for unsaved changes.
- Selecting a breadcrumb lists its siblings through `app_list_workspace_directory` in the tab’s workspace. Selecting a file opens or focuses its tab and returns keyboard focus to the active file’s breadcrumb.

## Terminal / TUI hosts & standalone REPL (`direct_cli`)

- On TUI hosts (`uiNegotiated === false`), only the 7 subagent delegation tools are registered.
- **`agx` / `side-extra` (`scripts/side-entry.mjs`)**: Connects directly to the shared daemon (`agx [--cwd <dir>] [--agent <id>] [--ui] [--session <uuid>] [prompt]`; install shims via `node ~/.gemini/config/plugins/agy-extra-harness/scripts/side-entry.mjs --install-bin`). Defaults to `local_cli` workspace isolation (`cliWorkspaceScopeId` derived from canonical `cwd`), accessing `ui_private` workbench sessions only when `--ui` or `--session <uuid>` is explicitly passed.

## Long-task background waiter and byte discipline

- **`scripts/wait-entry.mjs`**: Awaits multi-minute `subagent` turns out-of-band (`--session "<uuid>" --wait-token "<waitToken>"`), spilling outputs `> 6,144` UTF-8 bytes to `<pluginDataDir>/wait-outputs/output-<sessionId>-<turnId>.txt`.
- **Byte bounds**: `readTranscript` serves `<= 32 KiB` inline per turn (`readTurnOutput` pages remainder); `WaitSnapshot` caps inline output at `16 KiB` and `requires_action` details at `24 KiB`; `Attach to main chat` (`ui/update-model-context`) caps at `16 KiB` UTF-8.

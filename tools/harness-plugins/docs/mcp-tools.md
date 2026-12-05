# MCP tools and session lifecycle

[Plugin guide](../README.md) | [Architecture](architecture.md) | [Configuration](configuration.md) | [Drivers](drivers.md) | [Troubleshooting](troubleshooting.md)

Both `agy-subagent-acp` (server `acp`, tool prefix `agy-subagent-acp_acp`) and `agy-subagent-codex` (server `codex`, tool prefix `agy-subagent-codex_codex`) expose the same 10 model-facing lifecycle tools, plus UI-gated MCP App views and app-only helpers when the MCP client negotiates `capabilities.extensions["io.modelcontextprotocol/ui"]` during `initialize`.

## Model-facing tools

| Tool | Required arguments | Optional arguments | Purpose |
| --- | --- | --- | --- |
| `list_targets` | — | `cwd` | Discover available child harnesses, resolved runtimes (`wsl`, `linux`, `windows`, `darwin`), versions, binary paths, and active defaults. |
| `list_sessions` | — | `includeClosed` | List sessions owned by the calling host conversation (`sessionId`, `name`, `state`, `activeTurnId`, `lastTurnId`, `target`, `runtime`, `permissionTier`, `model`, `effort`, `turnCount`, `pendingRequestCount`). |
| `run` | `prompt`, `cwd` | `target` *(ACP)*, `name`, `intent` (`"review"` \| `"task"`), `additionalDirectories`, `runtime`, `permissionTier`, `model`, `effort`, `label`, `waitMs` | Open a pooled subagent session and start `turn-1`. `intent="review"` hard-pins `permissionTier="read-only"`. On UI-capable hosts, omitted `waitMs` defaults to a `2500 ms` first-card budget (`45000 ms` on text-only hosts; max `150000 ms`; `0` for immediate pollable return). |
| `resume` | `sessionId`, `prompt` | `permissionTier`, `model`, `effort`, `waitMs` | Start the next turn (`turn-N`) on an `idle` session (`sessionId` accepts UUID or owner-scoped `name` alias), preserving full child context. |
| `steer` | `sessionId`, `message` | `expectedTurnId` | Inject live mid-turn guidance into a `running` turn (`_session/steering` on ACP; `turn/steer` on Codex), verifying `expectedTurnId` when provided and listing blocking `requestId`s if paused in `requires_action`. |
| `wait` | `sessionId` | `turnId`, `waitMs` | Wait up to `waitMs` (`45000 ms` default, `150000 ms` max) for an active turn to settle or enter `requires_action`. |
| `peek` | `sessionId` | `turnId`, `outputOffset`, `outputLimit`, `requestId`, `detailsOffset`, `detailsLimit` | Model-safe non-blocking paging of immutable per-turn settled outputs (`turnId` + `outputOffset`, retained across `close()` and subsequent turns via `RetainedTranscriptStore`) or truncated `requires_action` request details (`requestId` + `detailsOffset`). Never emits raw `thought_delta` or `tool_call` chatter. |
| `respond` | `sessionId`, `decision`, and (`requestId` or `requestIds`) | `optionId`, `rememberForSession`, `answers`, `waitMs` | Idempotently resolve one (`requestId`) or multiple compatible one-shot (`requestIds`) pending requests on a session in `requires_action`. |
| `interrupt` | `sessionId` | — | Cancel the active turn (`5 s` cooperative grace; unresponsive subprocesses are forcefully reaped and closed so split-brain handles never survive). |
| `close` | `sessionId` | — | Immediately terminate the child subprocess group and free its active pool slot while preserving owner-bound `RetainedTranscriptStore` turn outputs and timeline history (`24 h` / `64`-session LRU). |

## UI-gated MCP Apps (`io.modelcontextprotocol/ui`)

When the connecting MCP host advertises `io.modelcontextprotocol/ui` (for example, Antigravity App `v2.34.0+`), `mcp-server.ts` additionally registers:

- **Inline Subagent Card (`ui://<driver>/card.html`, `<= 48 KiB` UTF-8)**: Attached via `_meta.ui.resourceUri` to `run`, `resume`, `wait`, and `respond` (with `< 2 KiB` bootstrap `structuredContent`), rendering live status, `model · effort · permission · runtime` badges, elapsed timer, inline approval actions, collapsible settled Markdown, and an **Open Live Transcript** button (`com.google.antigravity/toggle-aux-pane` `fileView` on `session-<uuid>.<driver>-subagent`).
- **Side-Panel Live Transcript Viewer (`view_transcript`, `file` entrypoint for `.<driver>-subagent`, `ui://<driver>/panel.html`, `<= 96 KiB` UTF-8)**: Streams live and retained per-turn prompts, reasoning thoughts, tool calls/outputs, gap indicators, sanitized Markdown, focus-preserving approval forms, and a bottom `Steer / Resume` + `Stop` bar (`<= 3` concurrent RPCs per view; polling pauses while hidden and closing a view never cancels the daemon turn).
- **Control Panel (`panel`, `aux_pane` + `global` entrypoints)**:
  - Unscoped `global` launches receive `GlobalPanelSnapshot` only (global `defaultPermissionTier`, `maxPermissionTier` ceiling, target selector, and non-secret model catalog; zero session or conversation data).
  - Conversation-scoped `aux_pane` launches (`_meta` owner verified) additionally manage per-conversation defaults (`Model`, `Effort`, `PermissionTier`, `Runtime`) and active conversation sessions.
- **App-only RPCs (`_meta.ui.visibility: ["app"]`)**: `app_get_global_state`, `app_set_global_preferences` (`expectedRevision` CAS; see [Configuration](configuration.md)), `app_get_conversation_state`, `app_list_conversation_sessions`, `app_set_conversation_defaults`, `app_probe_catalog`, `app_read_transcript` (bounded turn metadata & on-demand per-turn output slices), `app_send_session_message`, `app_respond_session`, and `app_session_action`.

On non-UI clients (`agy` CLI, Antigravity IDE, or any client omitting `io.modelcontextprotocol/ui`), `panel`, `view_transcript`, and all `app_*` tools are **omitted from `tools/list` and rejected in `tools/call`** so hidden app helpers are never exposed to the model.

## Delegation workflows: background `invoke_subagent` vs. direct MCP

| Workflow | When to choose | Completion & context behavior |
| --- | --- | --- |
| **Background worker (`invoke_subagent` with `codex-worker` or `acp-worker`)** *(Default)* | Code/plan reviews (`intent: "review"`), research sweeps, multi-file debugging, and parallel implementation. | Renders Antigravity's clickable `[ ∷ Role ]` pill in the main chat, runs asynchronously in the background, wakes the parent agent on completion with `Message from <Role> ⌄` containing only the final Markdown answer + transcript link (`session-<uuid>.<driver>-subagent`), and keeps intermediate child steps out of automatic parent context. |
| **Direct MCP tools (`list_targets`, `run`, `wait`, `resume`, `close`)** | Instant `list_targets` inspection, CLI-only environments without `invoke_subagent`, or tight caller-polled loops. | `run(waitMs: 0)` returns a pollable handle (`wait` / `list_sessions`); direct MCP calls do not push unsolicited completion wakeups to an idle parent turn. |

## Model-visible snapshot envelope and UTF-8 byte budgets

All snapshots are bounded in **UTF-8 bytes** inside `SessionPool` *before* daemon IPC serialization:

1. **Zero child working chatter in model text**: `running` snapshots include only `{ status, sessionId, turnId, name, target, cursor }` and wait instructions — never `thought_delta`, `tool_call` titles, or partial streaming text.
2. **Bounded terminal output (`<= 16,384` UTF-8 bytes inline)**: Larger final answers slice cleanly on Unicode code-point boundaries and append an immutable `peek(sessionId, turnId, outputOffset, outputLimit)` pointer that remains valid even after `close()` or later turns.
3. **Bounded `requires_action` envelope (`<= 24,576` UTF-8 bytes total)**: Renders up to `8` detailed `PendingActionRequest` blocks (`detailsPreview <= 1,024` UTF-8 bytes each when multiple requests are pending) plus a bounded `{ requestId, kind, title }` directory (`omittedPendingRequests` + `omittedPendingTotalCount`) so snapshot frames never exceed `24 KiB`.

## Resolving `requires_action` requests (`respond`)

| Request `kind` | Allowed `decision` | Safety & idempotency rules |
| --- | --- | --- |
| `permission` | `"selected"` (`optionId`), `"approved"` (optional `rememberForSession`), `"denied"`, `"cancelled"` | Multi-option chooser prompts (`> 1` `allow_once` or any `choice` option) set `requiresExplicitSelection: true` and reject generic `"approved"` across both live and remembered paths. Native persistent grants (`allow_always`, `acceptForSession`, `acceptWithExecpolicyAmendment`, `applyNetworkPolicyAmendment`) run **only** via explicit `"selected"`. Batch `requestIds` accepts **only** compatible one-shot `"approved" \| "denied" \| "cancelled"` permission requests and validates all IDs before mutating state. |
| `user_input` | `"answers"` (`answers`), `"denied"`, `"cancelled"` | Secret questions (`isSecret: true`) are auto-declined inside the driver and never surfaced over MCP. |
| `elicitation` | `"answers"`, `"selected"`, `"approved"`, `"denied"`, `"cancelled"` | URL-mode (`mode: "url"`) MCP elicitations default to `"cancel"` when unanswered so child plugins do not record permanent host denials. |

`SessionPool` records a per-turn `resolvedRequests` ledger: if a human resolves a request in the Side Panel while a background worker is paused, a subsequent duplicate `respond(requestId)` from the worker succeeds idempotently and returns the turn's live or settled `WaitSnapshot` without error.

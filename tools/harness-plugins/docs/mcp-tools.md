# MCP tools and session lifecycle

[Plugin guide](../README.md) | [Architecture](architecture.md) | [Configuration](configuration.md) | [Drivers](drivers.md) | [Troubleshooting](troubleshooting.md)

Both `agy-subagent-acp` (server `acp`, tool prefix `agy-subagent-acp_acp`) and `agy-subagent-codex` (server `codex`, tool prefix `agy-subagent-codex_codex`) expose the same 10 stateful MCP tools over single-channel text responses.

## Tool summary

| Tool | Required arguments | Optional arguments | Purpose |
| --- | --- | --- | --- |
| `list_targets` | — | `cwd` | Discover available child harnesses, resolved runtimes (`wsl`, `linux`, `windows`, `darwin`), versions, binary paths, and active defaults. |
| `list_sessions` | — | `includeClosed` | List sessions owned by the calling host conversation (`state`, `target`, `runtime`, `permissionTier`, `turnCount`, `latestSeq`, `nativeSessionId`, `pendingRequestCount`). |
| `run` | `prompt`, `cwd` | `target` *(ACP only)*, `additionalDirectories`, `runtime`, `permissionTier`, `model`, `label`, `waitMs` | Open a new subagent session in `SessionPool` and start its first turn (`cwd` must be an absolute path string and `prompt` a non-empty string; invalid inputs fail before reaching the daemon). |
| `resume` | `sessionId`, `prompt` | `permissionTier`, `waitMs` | Send a non-empty string follow-up turn to an `idle` session while preserving full child harness context. |
| `steer` | `sessionId`, `message` | — | Inject live mid-turn instructions into a `running` session (`_session/steering` on ACP when supported; `turn/steer` on Codex). |
| `wait` | `sessionId` | `waitMs`, `afterSeq` | Wait up to `waitMs` (default `45000` ms, max `150000` ms) for a `running` session to settle or enter `requires_action`. |
| `peek` | `sessionId` | `afterSeq`, `limit`, `outputOffset`, `outputLimit`, `requestId`, `detailsOffset`, `detailsLimit` | Non-blocking read of incremental live events (`seq > afterSeq`), zero-event (`limit: 0`) paged slices of settled outputs exceeding `256 KiB`, or paged approval/elicitation `details` exceeding `4 KiB`. |
| `respond` | `sessionId`, `requestId`, `decision` | `optionId`, `rememberForSession`, `answers`, `waitMs` | Resolve a pending permission approval, `user_input` question, or `elicitation` form on a session in `requires_action`. |
| `interrupt` | `sessionId` | — | Cancel the active turn cooperatively (keeping warm handles `idle` for future `resume` calls, or reaping unresponsive peers after grace). |
| `close` | `sessionId` | — | Immediately terminate the session and reap its underlying subprocess group. |

## Direct MCP vs. background worker subagents

Each plugin ships both an MCP server and a background bridge agent (`acp-worker` / `codex-worker`) plus a guiding skill (`subagent-acp` / `subagent-codex`):

| Invocation pattern | When to choose | Behavior |
| --- | --- | --- |
| **Direct MCP tools** (`run`, `resume`, `peek`, `steer`, `respond`, `close`) | Focused second-opinion code reviews, interactive multi-turn Q&A, target inspection (`list_targets`), or coordinating multiple sessions directly. | Zero wrapper-subagent token overhead; parent agent controls `waitMs`, `steer`, and `respond` directly. |
| **Background subagent** (`invoke_subagent` with `acp-worker` or `codex-worker`) | Long-running autonomous implementation or verification tasks executed alongside other local work. | Appears in the Antigravity Subagents panel, relays `requires_action` prompts to the parent via `send_message`, and calls `close` automatically once one-off tasks settle. |

## Snapshot format and bounded waits

`run`, `resume`, `wait`, and `respond` return a structured plain-text snapshot (`structuredContent` is intentionally omitted so MCP hosts never ingest duplicate JSON copies):

```text
status: completed
sessionId: 4866d769-bcac-424a-8582-1d27ea93f610
nativeSessionId: 01a23749-e35a-7352-9b2d-8de7848be7cb
label: Auth Flow Review
target: codex (windows) (runtime: windows, permissionTier: read-only)
cursor: 9
stopReason: completed

=== SUBAGENT OUTPUT ===
...
```

### Handling `status` transitions

- **`completed` / `idle` / `failed` / `closed`**: The turn has settled. Do **not** call `wait` again on an `idle`, `failed`, or `closed` session. Pass `sessionId` to `resume` for follow-up turns, or call `close` when finished.
- **`running`**: Returned when `waitMs` expires (`45000` ms default, `150000` ms max, or `0` for immediate background launch) while the turn continues in the daemon. Includes recent tool-call status and a `300`-char live stream tail. Call `wait` (passing `afterSeq: cursor`), `peek`, or `steer`.
- **`requires_action`**: One or more child requests require parent input before the turn can continue.

### Paging large outputs (`> 262,144` chars)

Inline `SUBAGENT OUTPUT` in snapshots is capped at `262,144` UTF-16 code units (always advancing by at least one complete Unicode code point so surrogate pairs never stall even at `outputLimit: 1`). When `outputTruncated` is triggered, the snapshot appends a zero-event (`limit: 0`) `peek` call to read subsequent pages without repeating historical events:

```json
{
  "sessionId": "<sessionId>",
  "limit": 0,
  "outputOffset": 262144,
  "outputLimit": 200000
}
```

## Resolving `requires_action` requests (`respond`)

When `status: requires_action` is returned, each pending item under `=== ACTION REQUIRED FROM PARENT ===` lists `requestId`, `kind` (`permission`, `user_input`, `elicitation`), `title`, optional `options` or `questions`, structured elicitation schema fields (`required`, type, choices, and numeric/string bounds rendered before prose), bounded `details`, and a tailored `respond hint`.

| `kind` | Valid `decision` values | Rules & safety invariants |
| --- | --- | --- |
| `permission` | `"selected"` (with `optionId`), `"approved"` (optional `rememberForSession: true`), `"denied"`, `"cancelled"` | Bridge-managed `decision="approved"` with `rememberForSession: true` sends a one-shot allow to the child and remembers the exact directional resource/command + `permissionTier` inside `SessionPool` (automatically cleared on tier downgrade). Native persistent grants (`allow_always` / `acceptForSession` / `scope: "session"`) are issued **only** when explicitly chosen via `decision="selected"`. If no `allow_once` option is offered, `decision="approved"` is rejected non-destructively. |
| `user_input` | `"answers"` (with `answers: { "<id>": value }`), `"denied"`, `"cancelled"` | Questions flagged `isSecret: true` are automatically declined inside the driver and never surfaced over plaintext MCP chat transcripts. |
| `elicitation` | `"answers"`, `"selected"`, `"approved"`, `"denied"`, `"cancelled"` | Supports string, number, boolean, and `string[]` field answers. |

Validation in `SessionPool.respond()` is **non-destructive**: passing an invalid `decision` or `optionId` returns an error while keeping the pending request intact for retry.

---
name: subagent-acp
description: >-
  Delegate coding, research, and review tasks directly to external ACP-compatible
  harnesses (DeepSeek Harness, Antigravity CLI, OpenCode, Codex-ACP, Gemini CLI)
  over the agy-subagent-acp_acp MCP tools.
---

# ACP Subagent Delegation (`agy-subagent-acp`)

Call `agy-subagent-acp_acp` MCP tools directly (`run`, `send`, `steer`, `wait`, `respond`, `inspect`, `cancel`) — there is no wrapper subagent.

## Common Call (`run`)

Read `<appDataDir>/mcp/agy-subagent-acp_acp/run.json` once if lazy-loaded, then call `run`:

```json
{
  "cwd": "/abs/path/to/workspace",
  "label": "Review config design",
  "intent": "review",
  "prompt": "Review the changes against these criteria...",
  "promptFile": "/abs/path/to/plan.md"
}
```

- **Defaults resolve automatically**: Omit `target`, `model`, `effort`, and `runtime` unless the user requested a specific one. Pass `intent: "review"` (or `permissionTier: "read-only"`) for `/plan` and read-only reviews, or `permissionTier: "workspace-write"` when file edits are authorized.
- **Large specs (`promptFile`)**: Pass `promptFile` pointing inside `cwd`, `additionalDirectories`, or `<appDataDir>/brain/<conversationId>/` instead of pasting large plans inline.
- **Unattended vs. interactive approvals**: Omit `onApprovalRequest` (`"ask"` default) to receive `status: "requires_action"` and resolve via `respond`; pass `onApprovalRequest: "deny"` to auto-decline out-of-tier escalations without blocking.
- **Turn convergence, long-task background waiter, & fan-out**:
  - For short tasks (`<= 2.5 min`), call `wait({ "sessionId": "<id>" })` in-turn until `status` is `"settled"` or `"requires_action"`.
  - For **long multi-minute tasks** (or once a first `wait` is still `"running"`), avoid repeated `150s` MCP `wait` polls that bloat context: launch the zero-token background task waiter via `run_command` (`WaitMsBeforeAsync: 500`, `NotificationTimeoutSeconds: 1800`) using the `sessionId` and `waitToken` from the `"running"` snapshot (locating `<pluginsDir>` at `<appDataDir>/../config/plugins`, e.g. `$HOME/.gemini/config/plugins` on Linux/macOS/WSL or `%USERPROFILE%\.gemini\config\plugins` on Windows):
    `node "$HOME/.gemini/config/plugins/agy-subagent-acp/scripts/wait-entry.mjs" --driver acp --session "<sessionUUID>" --wait-token "<waitToken>"` and **end your turn** — Antigravity's reactive background-task wakeup resumes you automatically when the session reaches `"settled"` or `"requires_action"`. Short answers arrive inline; long answers write a clean file reported as `outputFile: <path>` so you can call `read_file` on `<path>` directly with zero context duplication.
  - To run multiple ACP subagents concurrently, launch each with `"waitMs": 0` first, then await via `wait` or background `wait-entry.mjs`.
  - Pass `"keepOpen": true` only when you plan multi-turn follow-ups via `send`; otherwise finished sessions linger briefly (`3 min`) and clean up automatically.
- **Transcript links**: Format the returned `transcriptFileUri` as a clickable `[Open ACP Transcript](file:///...)` link in your reply, and never call `read_file` on `.acp-subagent` stub files. If an MCP response is paged (`outputTruncated: true`), read further pages via `inspect({ "action": "output", "sessionId": "<id>", "turnId": "<turnId>", "offset": <n> })`.

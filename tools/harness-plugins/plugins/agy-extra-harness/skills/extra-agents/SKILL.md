---
name: extra-agents
description: >-
  Delegate coding, research, and read-only review tasks directly to extra coding
  agents (Codex, DeepSeek Harness, Antigravity CLI, OpenCode, Codex-ACP, Gemini CLI,
  or custom ACP targets) over the agy-extra-harness_ext MCP tools.
---

# Extra Subagent Delegation (`agy-extra-harness`)

Call `agy-extra-harness_ext` MCP tools directly (`run`, `send`, `steer`, `wait`, `respond`, `inspect`, `cancel`) — there is no wrapper subagent.

## Common Call (`run`)

Read `<appDataDir>/mcp/agy-extra-harness_ext/run.json` once if lazy-loaded, then call `run`:

```json
{
  "cwd": "/abs/path/to/workspace",
  "agent": "codex",
  "label": "Review config design",
  "intent": "review",
  "prompt": "Review the changes against these criteria...",
  "promptFile": "/abs/path/to/plan.md"
}
```

- **Defaults & permanent review lock**: Omit `agent`, `model`, `effort`, and `runtime` unless a specific harness/model is desired (call `inspect({ "action": "agents", "cwd": "<absPath>" })` to discover available agents). Pass `intent: "review"` for `/plan` and read-only audits — `intent: "review"` permanently locks the session to `"read-only"` across all subsequent `send` turns and restarts.
- **Cross-agent follow-ups (`send`)**: Pass `"keepOpen": true` on `run` when multi-turn `send` follow-ups are planned. You may pass a new `"agent"` or `"model"` on `send` to switch harnesses mid-session via Portable Context Handoff (`intent` is accepted only on `run`).
- **Large specs (`promptFile`)**: Pass `promptFile` pointing inside `cwd`, `additionalDirectories`, or `<appDataDir>/brain/<conversationId>/` instead of pasting large plans inline.
- **Turn convergence, zero-token background waiter, & fan-out**:
  - For short tasks (`<= 2.5 min`), call `wait({ "sessionId": "<id>" })` in-turn until `status` is `"settled"` or `"requires_action"`.
  - For **long multi-minute tasks** (or once a first `wait` returns `"running"`), launch the zero-token background task waiter via `run_command` (`WaitMsBeforeAsync: 500`, `NotificationTimeoutSeconds: 1800`) using the `sessionId` and `waitToken` from the `"running"` snapshot:
    `node "$HOME/.gemini/config/plugins/agy-extra-harness/scripts/wait-entry.mjs" --session "<sessionUUID>" --wait-token "<waitToken>"` and **end your turn** — Antigravity wakes you automatically when the turn settles or enters `requires_action`. Long answers spill to `outputFile: <path>` so you can call `read_file` on `<path>` directly.
  - For parallel fan-out, launch each subagent with `"waitMs": 0`, then await via `wait` or `wait-entry.mjs`.
- **Transcript links**: Format any returned `transcriptFileUri` as `[Open Extra Subagent Transcript](file:///...)` in your reply, and never call `read_file` on `.extra-agent` routing stubs. Page truncated inline outputs via `inspect({ "action": "output", "sessionId": "<id>", "turnId": "<turnId>", "offset": <n> })`.

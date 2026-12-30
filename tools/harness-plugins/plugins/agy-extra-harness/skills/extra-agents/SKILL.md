---
name: extra-agents
description: >-
  Delegate coding, research, and read-only review tasks directly to extra coding
  agents (Codex, DeepSeek Harness, Antigravity CLI, OpenCode, Codex-ACP, Gemini CLI,
  or custom ACP targets) over the agy-extra-harness_ext MCP tools.
---

# Extra Subagent Delegation (`agy-extra-harness`)

Call `agy-extra-harness_ext` MCP tools directly (`run`, `send`, `steer`, `wait`, `respond`, `inspect`, `cancel`) — there is no wrapper subagent.

Read the [shared delegation instructions](../../scripts/delegation.md) before calling `run`. If lazy-loaded, first read `<appDataDir>/mcp/agy-extra-harness_ext/run.json`.

- **Large specs (`promptFile`)**: Pass `promptFile` pointing inside `cwd`, `additionalDirectories`, or `<appDataDir>/brain/<conversationId>/` instead of pasting large plans inline.
- **Turn convergence, zero-token background waiter, & fan-out**:
  - For short tasks (`<= 2.5 min`), call `wait({ "sessionId": "<id>" })` in-turn until `status` is `"settled"` or `"requires_action"`.
  - For **long multi-minute tasks** (or once a first `wait` returns `"running"`), launch the zero-token background task waiter via `run_command` (`WaitMsBeforeAsync: 500`, `NotificationTimeoutSeconds: 1800`) using the `sessionId` and `waitToken` from the `"running"` snapshot:
    `node "$HOME/.gemini/config/plugins/agy-extra-harness/scripts/wait-entry.mjs" --session "<sessionUUID>" --wait-token="<waitToken>"` and **end your turn** — Antigravity wakes you automatically when the turn settles or enters `requires_action`. Long answers spill to `outputFile: <path>` so you can call `read_file` on `<path>` directly.
- **Transcript links**: Format any returned `transcriptFileUri` as `[Open Extra Subagent Transcript](file:///...)` in your reply, and never call `read_file` on `.extra-agent` routing stubs.

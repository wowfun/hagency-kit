---
name: subagent-acp
description: >-
  Delegate coding, research, and review tasks to external ACP-compatible
  harnesses (DeepSeek Harness, Antigravity CLI, OpenCode, Codex-ACP, Gemini CLI)
  using background subagent execution, Side-Panel live transcripts, model/effort/permission
  controls, live steering, and bidirectional permission/elicitation handling.
---

# ACP Subagent Delegation (`agy-subagent-acp`)

Use this skill whenever the user asks to delegate work to an external ACP-compatible harness (`dsh`, `agy`, `opencode`, `codex-acp`, `gemini`, or custom profiles in `~/.config/hagency/harness-plugins.json`), or when cross-checking plans and code with an independent harness.

## Default Workflow: Background `acp-worker` Subagent

1. **Background Subagent (`invoke_subagent` with `TypeName: "acp-worker"`) — Default for Reviews, Research, & Implementation**:
   - Always prefer `invoke_subagent(TypeName: "acp-worker", Role: "<2-5 word role>", Prompt: "...")` for reviews, research, debugging, and coding tasks.
   - This surfaces Antigravity's clickable `[ ∷ Role ]` pill in the main transcript, runs asynchronously without polluting your context window with intermediate child tool calls or thoughts, lets the user watch/steer the child live in the Side Panel, and wakes you reactively with `Message from <Role> ⌄` containing only the settled answer.
2. **Direct MCP calls (`agy-subagent-acp_acp`: `list_targets`, `list_sessions`, `run`, `resume`, `steer`, `wait`, `peek`, `respond`, `interrupt`, `close`)**:
   - Use direct MCP calls for `list_targets` / `list_sessions` inspection, CLI-only environments without `invoke_subagent`, or explicit caller-polled flows (`run(waitMs: 0)` is pollable and does not push automatic wakeups).

## Mandatory Permission-Tier Mirroring

Explicitly specify the intended permission mode in every `acp-worker` brief (or `run` call):
- **Planning (`/plan`), reviews, or read-only research**: Pass `intent: "review"` and `permissionTier: "read-only"`.
- **Standard workspace implementation**: Pass `permissionTier: "workspace-write"` (or omit to inherit the user's conversation/global default in `~/.config/hagency/harness-plugins.json`, clamped by `maxPermissionTier`).
- Never attempt to bypass `maxPermissionTier`.

## Handling `requires_action` & Transcript Links

- When `acp-worker` relays a `requires_action` checkpoint, ask the user when destructive, out-of-scope, or multi-choice (`requiresExplicitSelection`), and forward their decision to the existing `acp-worker` via `send_message`.
- Preserve any clickable `[Open ACP Transcript](file:///...)` link returned by `acp-worker` in your reply to the user, and never call `read_file` on `.acp-subagent` routing stubs.

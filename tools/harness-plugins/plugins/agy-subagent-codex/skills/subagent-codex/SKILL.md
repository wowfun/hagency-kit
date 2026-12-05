---
name: subagent-codex
description: >-
  Delegate coding, code review, root-cause debugging, and second-opinion design
  checks to OpenAI Codex (`codex app-server --stdio`) across WSL and Windows with
  background subagent execution, Side-Panel live transcripts, model/effort/permission
  controls, live steering (`turn/steer`), and bidirectional approval/question handling.
---

# Codex Subagent Delegation (`agy-subagent-codex`)

Use this skill whenever the user asks to run, consult, or delegate work to OpenAI Codex, or when a task benefits from an independent Codex review or implementation thread.

## Default Workflow: Background `codex-worker` Subagent

1. **Background Subagent (`invoke_subagent` with `TypeName: "codex-worker"`) — Default for Reviews, Research, & Implementation**:
   - Always prefer `invoke_subagent(TypeName: "codex-worker", Role: "<2-5 word role>", Prompt: "...")` for code/plan reviews, research sweeps, debugging, and coding tasks.
   - This surfaces Antigravity's clickable `[ ∷ Role ]` pill in the main transcript, runs asynchronously in the background without polluting your context window with Codex's intermediate thoughts or command outputs, lets the user watch/steer Codex live in the right-hand Side Panel, and wakes you reactively with `Message from <Role> ⌄` containing only the settled answer.
   - After launching `codex-worker` (or multiple workers in parallel), continue independent local work or end your turn and wait reactively for completion or a `requires_action` relay.
2. **Direct MCP calls (`agy-subagent-codex_codex`: `list_targets`, `list_sessions`, `run`, `resume`, `steer`, `wait`, `peek`, `respond`, `interrupt`, `close`)**:
   - Use direct MCP calls for instant `list_targets` / `list_sessions` checks, in CLI-only environments without `invoke_subagent`, or when explicitly requested by the user. Note that direct `run(waitMs: 0)` returns a pollable session handle and does not push automatic wakeups.

## Mandatory Permission-Tier Mirroring

Explicitly state the intended permission mode in every `codex-worker` brief (or `run` call):
- **Planning (`/plan`), code/plan reviews, or read-only research**: Pass `intent: "review"` and `permissionTier: "read-only"` (enforced as `read-only` regardless of higher defaults).
- **Standard workspace implementation**: Pass `permissionTier: "workspace-write"` (or omit to inherit the user's conversation/global default in `~/.config/hagency/harness-plugins.json`, clamped by `maxPermissionTier`).
- **Autonomous / unattended modes**: `"auto-review"` (Codex Guardian) and `"full-access"` apply only when permitted by the user's trusted `maxPermissionTier`.

## Handling `requires_action` & Transcript Links

- When `codex-worker` relays a `requires_action` checkpoint, ask the user if the action is out-of-scope, destructive, or a clarifying question, then reply to the existing `codex-worker` via `send_message` (for multiple compatible one-shot permission requests, `respond` supports `requestIds: [...]`).
- Preserve any clickable `[Open Codex Transcript](file:///...)` link returned by `codex-worker` in your summary to the user so they can inspect the retained subagent transcript in the Side Panel. Do not call `read_file` on `.codex-subagent` routing stubs.

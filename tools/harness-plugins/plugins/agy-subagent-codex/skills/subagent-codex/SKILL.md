---
name: subagent-codex
description: >-
  Delegate coding, code review, root-cause debugging, and second-opinion design
  checks to OpenAI Codex (`codex app-server --stdio`) across WSL and Windows with
  persistent multi-turn threads, live mid-turn steering (`turn/steer`),
  incremental peeking, and bidirectional approval/question handling.
---

# Codex Subagent Delegation (`agy-subagent-codex`)

Use this skill whenever the user asks to run, consult, or delegate work to OpenAI Codex, or when a complex engineering task benefits from an independent Codex review or implementation thread.

## Choosing Direct MCP vs. Background `codex-worker` Subagent

1. **Direct MCP calls (`agy-subagent-codex_codex` tools: `list_targets`, `run`, `resume`, `steer`, `wait`, `peek`, `respond`, `interrupt`, `close`, `list_sessions`)**:
   - Preferred for quick code reviews, second opinions, checking WSL/Windows Codex installations (`list_targets`), or interactive multi-turn orchestration with zero wrapper-agent token overhead.
2. **Background Subagent (`invoke_subagent` with `TypeName: "codex-worker"`)**:
   - Preferred when launching longer autonomous Codex tasks in parallel so they appear in the Antigravity Subagents panel and wake you reactively via `send_message`.

## WSL & Windows Dual-Environment Selection (`runtime`)

- **`runtime: "auto"` (Default)**: Automatically prefers same-environment Codex (WSL `codex` when inside WSL) and seamlessly falls back to Windows `codex.exe` (including VS Code extension bundled binaries and `%USERPROFILE%\.codex` auth) with automatic `wslpath` and `WSLENV` bridging.
- **`runtime: "wsl"` / `"windows"` / `"native"`**: Pass explicitly when the user specifies which Codex installation to run.

## Mandatory Permission-Tier Mirroring

Always align `permissionTier` with your current host operating mode:
- **Planning (`/plan`) or read-only review/research**: MUST pass `permissionTier: "read-only"`.
- **Standard workspace implementation**: Pass `permissionTier: "workspace-write"` (or omit to use the configured default).
- Out-of-workspace writes, command approvals, and `requestUserInput` prompts surface as `status: "requires_action"` — resolve via `respond` (asking the user first when destructive or ambiguous).

## Handling Bidirectional `requires_action` & Multi-Turn Sessions

- **`status: "requires_action"`**: Inspect `pendingRequests` (`requestId`, `kind`, `title`, `options`, `questions`). Resolve within-scope requests via `respond` (`decision="approved"` / `"selected"` / `"denied"` for approvals, or `decision="answers"` / `"denied"` / `"cancelled"` for user-input/elicitation); ask the user first when destructive, out-of-scope, or ambiguous.
- **`status: "running"`**: Returned when a turn exceeds `waitMs` (`60000` ms default, `150000` ms max). Call `peek` (`afterSeq`) to inspect live thoughts/tools/output, `steer` (`turn/steer`) to inject mid-turn guidance, or `wait` (`afterSeq: cursor`) to continue waiting.
- **Follow-ups & Cleanup**: Reuse `sessionId` with `resume` for multi-turn follow-ups; call `close` once the thread is no longer needed so the underlying `codex app-server` subprocess is freed immediately.

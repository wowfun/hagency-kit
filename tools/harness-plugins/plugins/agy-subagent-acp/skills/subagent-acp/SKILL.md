---
name: subagent-acp
description: >-
  Delegate coding, research, and review tasks to external ACP-compatible
  harnesses (DeepSeek Harness, Antigravity CLI, OpenCode, Codex-ACP, Gemini CLI)
  using persistent multi-turn sessions, live mid-turn steering, incremental output
  peeking, and bidirectional permission/elicitation handling.
---

# ACP Subagent Delegation (`agy-subagent-acp`)

Use this skill whenever the user asks to delegate work to an external ACP-compatible harness (such as `dsh`, `agy`, `opencode`, `codex-acp`, or a custom profile configured in `~/.config/hagency/subagents.json`), or when cross-checking plans and code with a second independent harness.

## Choosing Direct MCP vs. Background `acp-worker` Subagent

1. **Direct MCP calls (`agy-subagent-acp_acp` tools: `list_targets`, `run`, `resume`, `steer`, `wait`, `peek`, `respond`, `interrupt`, `close`, `list_sessions`)**:
   - Preferred for focused reviews, multi-turn Q&A, inspecting available ACP targets (`list_targets`), or orchestrating multiple sessions directly with zero wrapper-agent token overhead.
2. **Background Subagent (`invoke_subagent` with `TypeName: "acp-worker"`)**:
   - Preferred when launching long-running background tasks alongside other local work so the session appears in the Antigravity Subagents panel and wakes you reactively on completion or `requires_action`.

## Mandatory Permission-Tier Mirroring

Always align `permissionTier` with your current host operating mode:
- **Planning (`/plan`) or read-only research**: MUST pass `permissionTier: "read-only"`.
- **Standard workspace implementation**: Pass `permissionTier: "workspace-write"` (or omit to use the user's configured default).
- Never attempt to bypass `maxPermissionTier`; out-of-workspace writes or elevated commands surface as `status: "requires_action"`.

## Handling Bidirectional `requires_action` & Multi-Turn Sessions

- **`status: "requires_action"`**: Inspect `pendingRequests` (`requestId`, `kind`, `title`, `options`, `questions`). If within the user's approved task scope, answer via `respond`; if destructive, out-of-scope, or genuinely ambiguous, ask the user first and forward their decision via `respond`.
- **`status: "running"`**: Returned when a turn exceeds `waitMs` (`60000` ms default, `150000` ms max). Call `peek` (`afterSeq`) to check live progress, `steer` to adjust course mid-turn, or `wait` to continue waiting.
- **Follow-ups & Cleanup**: Reuse `sessionId` with `resume` for multi-turn follow-ups; call `close` once the session is no longer needed so child processes are freed immediately.

# Subagent Codex Bridge (`agy-subagent-codex`)

Integrates OpenAI Codex (`codex app-server --stdio`) as a stateful, bidirectional subagent inside Antigravity across Linux, macOS, Windows, and WSL.

## Features

- **WSL & Windows Cross-Environment Support**: Automatically detects Codex installations in both WSL and Windows (including VS Code/Cursor extension binaries and `%USERPROFILE%\.codex`), prefers same-environment when both exist, falls back across environments automatically, and translates `/mnt/<drive>` and verified distro UNC paths plus `WSLENV` transparently.
- **Persistent Session Pool & Live Steering**: Multi-turn `resume`, live mid-turn `steer` (`turn/steer`), incremental `peek`, `interrupt`, and jittered SQLite startup retry.
- **Bidirectional Native Approvals & Questions**: Bridges `requestApproval`, `requestUserInput`, and MCP `elicitation` into structured `requires_action` events resolved via `respond`.
- **Dual Invocation**: Call MCP tools directly or delegate asynchronously via `invoke_subagent` (`codex-worker`).

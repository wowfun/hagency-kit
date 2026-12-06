# Subagent Codex Bridge (`agy-subagent-codex`)

Integrates OpenAI Codex (`codex app-server --stdio`) directly over MCP as a stateful, bidirectional subagent inside Antigravity across Linux, macOS, Windows, and WSL, with interactive MCP App cards, Side-Panel live transcripts, and a Model / Effort / Default Permission control panel.

## Features

- **Direct Zero-Hop MCP Delegation**: Call `agy-subagent-codex_codex` (`run`, `send`, `steer`, `wait`, `respond`, `inspect`, `cancel`) directly without a wrapper subagent — rendering one live Inline Subagent Card per turn, `promptFile` support for large specs, `onApprovalRequest` (`"ask"` \| `"deny"`), and Side-Panel live transcripts (`.codex-subagent`) with Thoughts, Commands, Approvals, Steer/Resume composer, and Stop controls.
- **Shared Control Panel (`aux_pane` & `global`)**: Inspect live Codex models and per-model reasoning efforts (`model/list`), configure conversation and global defaults (`~/.config/hagency/harness-plugins.json`), and manage active sessions.
- **WSL & Windows Unattended Support**: Detects Codex across WSL and Windows (`%USERPROFILE%`, WinGet, IDE extensions), selects Windows 11 `mxc` AppContainer sandboxing with verified readiness fallback, strips inherited WSL loopback proxies while preserving mounted `CODEX_HOME`, and supports one-shot batch `respond(requestIds)`.

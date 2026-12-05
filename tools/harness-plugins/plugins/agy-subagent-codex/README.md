# Subagent Codex Bridge (`agy-subagent-codex`)

Integrates OpenAI Codex (`codex app-server --stdio`) as a stateful, bidirectional subagent inside Antigravity across Linux, macOS, Windows, and WSL, with interactive MCP App cards, Side-Panel live transcripts, and a Model / Effort / Default Permission control panel.

## Features

- **Native-Grade Subagent UX**: Delegate tasks via `invoke_subagent` (`codex-worker`) for clickable `[ ∷ Role ]` main-chat pills, zero parent-context bloat, settled `Message from <Role> ⌄` final answers, and Side-Panel live transcripts (`.codex-subagent`) with live Thoughts, Commands, Approvals, Steer/Resume composer, and Stop controls.
- **Shared Control Panel (`aux_pane` & `global`)**: Inspect live Codex models and per-model reasoning efforts (`model/list`), configure conversation and global defaults (`~/.config/hagency/harness-plugins.json`), and manage active sessions.
- **WSL & Windows Unattended Support**: Detects Codex across WSL and Windows (`%USERPROFILE%`, WinGet, IDE extensions), selects Windows 11 `mxc` AppContainer sandboxing with verified readiness fallback, strips inherited WSL loopback proxies while preserving mounted `CODEX_HOME`, and supports one-shot batch `respond(requestIds)`.

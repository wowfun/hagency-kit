# Subagent ACP Bridge (`agy-subagent-acp`)

Integrates any [Agent Client Protocol (ACP)](https://agentclientprotocol.com) compatible coding harness (`dsh --profile acp`, `agy acp --stdio`, `opencode acp`, `codex-acp`, `gemini`, or custom profiles) as a stateful, bidirectional subagent inside Antigravity, with interactive MCP App cards, Side-Panel live transcripts, and a Model / Effort / Default Permission control panel.

## Features

- **Native-Grade Subagent UX**: Delegate tasks via `invoke_subagent` (`acp-worker`) for clickable `[ ∷ Role ]` main-chat pills, zero parent-context bloat, settled `Message from <Role> ⌄` final answers, and Side-Panel live transcripts (`.acp-subagent`) with live Thoughts, Tool Calls, Approvals, Steer/Resume composer, and Stop controls.
- **Shared Control Panel (`aux_pane` & `global`)**: Switch ACP targets, inspect and probe per-target models and reasoning efforts (`thought_level`), configure conversation and global defaults (`~/.config/hagency/harness-plugins.json`), and manage active sessions.
- **Hardened Multi-Target ACP Runtime**: Live `config_option_update` synchronization, full-bridge Chooser Guard on multi-option prompts, scoped `agy` deferred-turn & executor-error handling, and per-turn `RetainedTranscriptStore` persistence across `close()`.

# Subagent ACP Bridge (`agy-subagent-acp`)

Integrates any [Agent Client Protocol (ACP)](https://agentclientprotocol.com) compatible coding harness (such as DeepSeek Harness `dsh --profile acp`, Antigravity CLI `agy acp --stdio`, OpenCode `opencode acp`, `codex-acp`, or custom ACP servers) as a stateful, bidirectional subagent inside Antigravity.

## Features

- **Shared Persistent Session Pool**: Backed by an on-demand local Session Daemon (`UDS` / `Named Pipe`) supporting multi-turn `resume`, live mid-turn `steer`, incremental event `peek`, `interrupt`, and automatic idle TTL cleanup.
- **Bidirectional Requests**: Surfaces native ACP `session/request_permission` and `elicitation/create` prompts as structured `requires_action` states resolved via `respond`.
- **Auto-Detected Presets & Custom Profiles**: Automatically discovers installed `agy`, `dsh`, `opencode`, `codex-acp`, and `gemini` binaries across WSL/Linux/macOS/Windows, and reads custom targets from `~/.config/hagency/subagents.json`.
- **Dual Invocation**: Call MCP tools directly or delegate asynchronously via `invoke_subagent` (`acp-worker`).

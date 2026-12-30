# Extra Harness (`agy-extra-harness`)

Unified Antigravity plugin integrating Codex (`codex app-server`) and Agent Client Protocol (ACP) coding harnesses (`dsh --profile acp`, `agy acp --stdio`, `opencode acp`, `codex-acp`, `gemini`, and custom profiles) through one shared detached daemon (`agy-extra-harness_ext`).

The [Codex plugin](../codex-extra-harness/README.md) shares this daemon, global preferences and user-visible history. Each host authorizes model calls separately.

## Two Modes of Collaboration

- **Subagent Delegation (`extra-agents` skill)**: Main agent delegates coding, research, and read-only review tasks via `run`, `send`, `steer`, `wait`, `respond`, `inspect`, and `cancel`. Inline status cards and `.extra-agent` transcript viewers lock Workspace, Agent, Mode/Permissions, and Model/Effort controls to the main agent while allowing the user to `Steer`, `Stop`, and answer approvals/questions.
- **Zero-Context Extra Harness & Extra Side Chat (`Extra Harness` left sidebar, `Extra Side Chat` side/companion pane & `agx` / `side-extra` CLI)**: Chat directly with any extra agent out-of-band (zero main-agent context or token overhead) across workspace-grouped sessions, switch Workspace, Agent, Permissions, Model, and Effort with automatic 128-bit nonce-delimited Portable Context Handoff (`<= 64 KiB`, zero raw tool output leakage), open **Extra Side Chat** side-by-side or from the Antigravity `+` menu, or run `agx` / `side-extra` in a terminal (`node ~/.gemini/config/plugins/agy-extra-harness/scripts/side-entry.mjs --install-bin`), and optionally click **Attach to main chat** (`ui/update-model-context`) to share conclusions with the main agent.

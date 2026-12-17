# Harness Plugins (`agy-extra-harness`)

Language: English | [简体中文](README.zh-CN.md)

Unified TypeScript runtime, upstream `pretty-aui` MCP Apps workbench, and the **`agy-extra-harness`** Antigravity plugin (`agy-extra-harness_ext`) for both **main-agent subagent delegation** and **user-driven extra-agent chat** (isolated from the main agent's trajectory across the **Extra Harness** full-page workbench, **Extra Side Chat** companion pane with removable context pills, and standalone zero-context `agx` / `side-extra` terminal REPL) across OpenAI Codex (`codex app-server --stdio`) and ACP harnesses (`dsh`, `agy`, `opencode`, `codex-acp`, `gemini`, and custom profiles) on Linux, macOS, Windows, and WSL.

## Installation

Requires Node.js `>= 22.12` (or `^20.19.0`) and `pnpm`. Build, validate, and install from `tools/harness-plugins`:

```sh
pnpm install
pnpm run build
pnpm run validate:agy

# Install into Antigravity (~/.gemini/config/plugins/) and optionally add `agx` / `side-extra` to ~/.local/bin
agy plugin install ./plugins/agy-extra-harness
node ~/.gemini/config/plugins/agy-extra-harness/scripts/side-entry.mjs --install-bin
```

| Surface / Package | Role & capabilities |
| --- | --- |
| [`plugins/agy-extra-harness`](plugins/agy-extra-harness/README.md) | Unified MCP server `ext` (`agy-extra-harness_ext`), Inline Session Card (`ui://extra/card.html`) + Extra Harness / Extra Side Chat responsive workbench (`ui://extra/workbench.html`) + Extra Subagent Transcript Viewer (`ui://extra/viewer.html`, `.extra-agent`), zero-context terminal REPL (`agx` / `side-extra` / `scripts/side-entry.mjs`), `extra-agents` delegation skill, and `Stop` cancel hook |
| `packages/core` (`@hagency/subagent-core`) | Shared detached daemon (`hagency-extra-harness`), `OpaqueCallerPrincipal` RBAC policy, `SessionPool` (`LogicalSession` + per-session transition chain + generation-fenced driver handles + CSPRNG nonce handoff), coalesced JSONL `RetainedTranscriptStore` + `NativePrivacyTombstones`, `Chat`/`Subagent` scoped choice resolver, `WorkspaceRegistryStore`, and process-group supervisor |
| `packages/driver-acp` (`@hagency/subagent-driver-acp`) | ACP targets (`agy`, `dsh`, `opencode`, `codex-acp`, `gemini`, custom `acp.targets`), live `configOptions` sync, Chooser Guard, `session/list` + `session/load`, and `_session/steering` |
| `packages/driver-codex` (`@hagency/subagent-driver-codex`) | OpenAI Codex (`codex app-server --stdio`), native + WSL->Windows discovery, Windows 11 `mxc` sandbox, `model/list` catalog probe, `turn/steer`, and reverse approval/question RPCs |
| `packages/panel-ui` (`@hagency/subagent-panel-ui`) | Upstream `pretty-aui` `web-dom` recipes (`session-panel`, `session-organizer`, `session-card`, `workbench-shell`, `workspace-picker`, `directory-picker`, `settings-dialog`) and `@pretty-aui/session` compiled to self-contained `card.html`, `viewer.html`, & `workbench.html` |
| `packages/host-mcp` (`@hagency/subagent-host-mcp`) | Zero-SDK stdio MCP server (`io.modelcontextprotocol/ui` two-legged view-boot leases), `wait-entry.mjs`, `side-entry.mjs` terminal REPL, and fast-path `Stop` hook |

> **Linux / WSL Desktop note:** If your desktop launcher does not source `~/.nvm`, symlink Node into `~/.local/bin` (`ln -sf "$(command -v node)" ~/.local/bin/node`).

## Two collaboration modes, one unified workbench

1. **Main-Agent Subagent Delegation (`run`, `send`, `steer`, `wait`, `respond`, `inspect`, `cancel`)**:
   - The main agent delegates coding, research, or `intent="review"` tasks directly to `"codex"` or any ACP agent using `subagent` overrides (falling back to top-level `global` defaults), mounting an Inline Session Card per turn (`ui://extra/card.html`) and a `.extra-agent` transcript viewer (`ui://extra/viewer.html`) where Workspace/Agent/Mode/Model controls are locked (`readOnly: true`) while the user can `Steer`, `Stop`, or answer `InteractionCard` prompts.
2. **Direct User Chat (`Extra Harness`, `+` -> `Extra Side Chat`, & `agx` / `side-extra`)**:
   - **Full-page (`Extra Harness` in left sidebar)**: Responsive 3-column workbench whose primary draft opens with no shared context by default. Opening the right-hand **Extra Side Chat** companion split from an active left-pane session seeds a removable **Left chat context** pill from the peer transcript before the first message is sent — dismiss (`×`) the pill in the composer before sending for zero shared context. Includes workspace-grouped session tree, composer `WorkspacePicker` + in-app `DirectoryBrowser`, persistent composer Agent / Model / Permissions controls (serving as the live `global` configuration across Extra Harness and Extra Side Chat), and `General` / `Agent` Settings (`Subagent` overrides + runtime & transcript controls).
   - **Side pane (`+` -> `Extra Side Chat`)**: Compact single-column chat that seeds recent main-conversation messages by default as a removable **Main chat context** pill before the first message is sent — dismiss (`×`) the pill in the composer before sending so nothing from the main chat is sent to the target harness. Side-chat turns stay out of the main agent's trajectory unless explicitly attached via **Attach to main chat** (see [Architecture](docs/architecture.md) for byte, delivery, and storage contracts).
   - **Terminal / TUI**: Run `agx` or `side-extra` in a split terminal pane (`node ~/.gemini/config/plugins/agy-extra-harness/scripts/side-entry.mjs --install-bin` once, or run `scripts/side-extra` directly); terminal sessions never seed main-chat context (pass `--new` to force a fresh session instead of resuming the latest local session).

## Configuration quick start

User defaults live in `~/.config/hagency/harness-plugins.json` with two tiers — top-level **`global`** defaults and optional **`subagent`** overrides where any non-empty `subagent` field overrides the same-named `global` field (see [Configuration](docs/configuration.md)):

```json
{
  "defaultAgent": "dsh",
  "defaultPermissionTier": "full-access",
  "subagent": {
    "defaultAgent": "codex",
    "defaultPermissionTier": "workspace-write"
  }
}
```

## Documentation

Authoritative contracts live in [Architecture](docs/architecture.md), [MCP tools](docs/mcp-tools.md), [Configuration](docs/configuration.md), [Drivers](docs/drivers.md), [Development](docs/development.md), and [Troubleshooting](docs/troubleshooting.md).

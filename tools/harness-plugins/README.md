# Harness Plugins

Language: English | [简体中文](README.zh-CN.md)

The Antigravity, Codex, and DeepSeek Harness plugins share a TypeScript daemon, user settings, session history and a `pretty-aui` workbench. All support delegation to Codex and ACP targets, plus independent terminal chat. Each main model can access only the delegated sessions authorized for its host and thread.

## Installation

Use Node.js 22.12+ or 20.19.x and `pnpm`. Run workspace commands from the repository root (`hagency-kit/`):

```sh
pnpm install
pnpm run stage:agy
pnpm run validate:agy

# Install into Antigravity (~/.gemini/config/plugins/) and optionally add `agx` / `side-extra` to ~/.local/bin
agy plugin install ./tools/harness-plugins/plugins/agy-extra-harness
node ~/.gemini/config/plugins/agy-extra-harness/scripts/side-entry.mjs --install-bin
```

For DeepSeek Harness 0.3.0-rc.4 (or the matching `^0.3.0-rc.4` range), stage the native bundle from the repository root and add `tools/harness-plugins/plugins/dsh-extra-harness` in DSH's **Plugins** page:

```sh
pnpm run stage:dsh
pnpm run validate:dsh
```

| Surface / Package | Role & capabilities |
| --- | --- |
| [`plugins/codex-extra-harness`](plugins/codex-extra-harness/README.md) | Delegate via `hagency_extra`. MCP Apps clients also offer inline cards, a workbench with files, and a transcript viewer. New drafts include removable context from a verified main thread. |
| [`plugins/agy-extra-harness`](plugins/agy-extra-harness/README.md) | Unified MCP server `ext` (`agy-extra-harness_ext`), Inline Session Card (`ui://extra/card.html`) + Extra Harness / Extra Side Chat responsive workbench (`ui://extra/workbench.html`) + Extra Subagent Transcript Viewer (`ui://extra/viewer.html`, `.extra-agent`), zero-context terminal REPL (`agx` / `side-extra` / `scripts/side-entry.mjs`), `extra-agents` delegation skill, and `Stop` cancel hook |
| [`plugins/dsh-extra-harness`](plugins/dsh-extra-harness/README.md) | Native DSH bundle with `extra_run`, `extra_send`, `extra_steer`, `extra_wait`, `extra_inspect`, `extra_cancel` and the `extra-agents` skill; the shared workbench as an **Extra Harness** sidebar page; **Extra Side Chat** and **Extra Files** as DSH right-sidebar Start-guide cards, with Extra Side Chat carrying a removable snapshot of the current DSH chat; user-only approval handling; DSH-session workspace and permission caps |
| `../../packages/harness-core` (`@hagency/harness-core`) | Policy-free process supervision, explicit invocation & deterministic Windows/WSL shim unwrapping, environment hygiene & secret redaction, symlink/UNC path containment, NDJSON framing, and `HarnessRuntimeCache` |
| `../../packages/driver-acp` (`@hagency/driver-acp`) | Unified ACP session engine (`openSession` interactive + `probeAcpTarget` / `runAcpFixedTask` hermetic entrypoints), live `configOptions` sync, Chooser Guard, `session/list` + `session/load`, and `_session/steering` |
| `../../packages/driver-codex` (`@hagency/driver-codex`) | OpenAI Codex (`codex app-server --stdio`), native + WSL->Windows discovery, Windows 11 `mxc` sandbox, `model/list` catalog probe, `turn/steer`, high-water token delta accounting, and reverse approval/question RPCs |
| `../../packages/extra-core` (`@hagency/extra-core`) | Shared detached daemon (`hagency-extra-harness`) with `runtimeBuildId` active `beginDrain` handover and `<persistDir>/store-writer.lock`, `resolveCallerScope` config narrowing, `OpaqueCallerPrincipal` RBAC policy, `SessionPool`, coalesced JSONL `RetainedTranscriptStore` + `NativePrivacyTombstones`, and `WorkspaceRegistryStore` |
| `../../packages/panel-ui` (`@hagency/extra-panel-ui`) | Upstream `pretty-aui` `web-dom` recipes (`session-panel`, `session-organizer`, `session-card`, `workbench-shell`, `companion-dock`, `file-tree-controller`, `file-tree`, `file-viewer`, `workspace-picker`, `directory-picker`, `settings-dialog`) and `@pretty-aui/session` compiled to self-contained `card.html`, `viewer.html`, & `workbench.html`; the same app is bundled into the DSH client and embedded in a ShadowRoot |
| `../../packages/host-mcp` (`@hagency/extra-host-mcp`) | Zero-SDK stdio MCP server (`io.modelcontextprotocol/ui` two-legged view-boot leases), in-process engine mode for host bundles, `wait-entry.mjs`, `side-entry.mjs` terminal REPL, and fast-path `Stop` hook |
| `../../packages/host-dsh` (`@hagency/extra-host-dsh`) | DSH host adapter: native model tools, DSH identity/permission/workspace projection, DSH chat context seeds, owner-only web RPC, and the client slot, ShadowRoot workbench, and Extra Side Chat tab glue |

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

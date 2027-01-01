# Hagency Kit

Language: English | [简体中文](README.zh-CN.md)

Reusable Agent skills, workflow profiles, prompt snippets, cross-harness subagent plugins, and the `hgc` CLI for AI-assisted software engineering and content workflows.

## Repository layout

| Path | Purpose |
| --- | --- |
| [`skills/`](skills/) | Agent-agnostic `SKILL.md` packages (`analyze-diff`, `diagnose-ai-workflow`, `log-analyzer`; retired skills live under `skills/deprecated/`). |
| [`.agents/config/hagency/profiles/`](.agents/config/hagency/profiles/) | Scene-specific skill and tool bundle definitions (`dev`, `content`). |
| [`snippets/`](snippets/) & [`agents/`](agents/) | Reusable prompt fragments (`dev`, `content`, `skill`) and specialized agent specs. |
| [`.agents/config/hagency/config.toml`](.agents/config/hagency/config.toml) | Workspace checkout defaults, shared tool declarations (`playwright`, `ffmpeg`, `gh`, `rg`, `markitdown`, `yt-dlp`), and external Git skill sources. |
| [`.agents/config/hagency/cleanup.toml`](.agents/config/hagency/cleanup.toml) | Repository cleanup policy (`clean.project_default`) for `hgc file clean`. |
| [`packages/`](packages/) | Shared `@hagency/*` TypeScript workspace (`@hagency/harness-core`, `@hagency/driver-acp`, `@hagency/driver-codex`, and internal `@hagency/extra-*` packages). |
| [`tools/hagency-cli/`](tools/hagency-cli/README.md) | Python CLI (`hgc`) for workspace management, file sync, artifact cleanup, and local model proxying. |
| [`tools/hagency-connectors/`](tools/hagency-connectors/README.md) | Public npm CLI (`@hagency/connectors`, bin: `hgcn`) for local-first feed/podcast ingestion, SQLite FTS search, bilingual ACP summarization, and static site export. |
| [`tools/harness-plugins/`](tools/harness-plugins/README.md) | Antigravity, Codex and DeepSeek Harness plugins consuming `./packages/*`, with a `pretty-aui` workbench and independent terminal. |

## Quick start (`hgc`)

Requires Python 3.11+. Install `hgc` from the repository root (`[all]` includes optional SFTP sync and local model-proxy dependencies; omit `[all]` for a lightweight base install):

```sh
uv tool install -e 'tools/hagency-cli[all]'
hgc --help

# List and install workspace skills into ./.agents/skills (or pass --dir / --global)
hgc config include .
hgc skill ls --source hagency-kit
hgc skill add hagency-kit:skills/analyze-diff --dry-run
hgc skill add hagency-kit:skills/analyze-diff

# Check declared CLI tools and apply a profile together with its tools
hgc tool ls
hgc source sync --profile dev
hgc config apply -P dev --dir /path/to/project --with-tools
```

- **Configuration discovery**: Global layers load first, followed by the nearest workspace. Run `hgc config ls` to inspect the order.
- **Shell completion**: Run `hgc --install-completion` or `hgc --show-completion bash`.
- **Full CLI reference**: See the [Hagency CLI guide](tools/hagency-cli/README.md#documentation) and [Architecture](tools/hagency-cli/docs/architecture.md).

## Workspace skills (`skills/`)

Active skills under `skills/` are agent-agnostic and ready to link via `hgc skill add hagency-kit:skills/<name>`:

| Skill | When to use | What it produces |
| --- | --- | --- |
| [`analyze-diff`](skills/analyze-diff/SKILL.md) | Reviewing git diffs, commit ranges, branch comparisons, or pasted changesets | Release-oriented summaries, categorized change lists, risk notes, testing gaps, and draft release notes. |
| [`diagnose-ai-workflow`](skills/diagnose-ai-workflow/SKILL.md) | Auditing prompts, agent workflows, toolchains, multi-agent setups, or production readiness | Evidence-backed health scores and remediation steps across prompts, context, tools, architecture, safety, and reliability. |
| [`log-analyzer`](skills/log-analyzer/SKILL.md) | Investigating application, server, JSON, CI, or rotated `.gz` logs | Bounded, redacted log sampling that explains error spikes, failure chains, slow requests, and incident timelines. |

Skills archived under `skills/deprecated/` are skipped during normal discovery, completion, and wildcard selection, and are only installed when referenced by exact path.

## Profiles and tools (`.agents/config/hagency/profiles/` & `.agents/config/hagency/config.toml`)

Each profile under `.agents/config/hagency/profiles/<name>/config.toml` curates skill selectors from `hagency-kit` and external sources declared in [`.agents/config/hagency/config.toml`](.agents/config/hagency/config.toml), and inherits the workspace tool catalog (`playwright`, `ffmpeg`, `gh`, `rg`, `markitdown`, `yt-dlp`):

| Profile | Config | Focus |
| --- | --- | --- |
| `dev` | [`.agents/config/hagency/profiles/dev/config.toml`](.agents/config/hagency/profiles/dev/config.toml) | Refactoring, systematic debugging, TDD, prototyping, codebase design, frontend design, and technical writing. |
| `content` | [`.agents/config/hagency/profiles/content/config.toml`](.agents/config/hagency/profiles/content/config.toml) | Slide decks, architecture diagrams, concept explainers (`eli5`), writing, and product video workflows. |

Sync a profile's external sources first (`hgc source sync --profile <name>`), then materialize its skills into a project's `.agents/skills` directory (`hgc config apply -P <name> -d /path/to/project`, adding `-T` to ensure effective tools; see [Profiles](tools/hagency-cli/docs/workspace/config.md) and [Tools](tools/hagency-cli/docs/workspace/tools.md)).

## Harness plugins (`tools/harness-plugins/`)

For Codex, follow the [Codex installation instructions](tools/harness-plugins/plugins/codex-extra-harness/README.md). For DeepSeek Harness 0.3.0-rc.4, build the native bundle with `pnpm run stage:dsh` and add [`plugins/dsh-extra-harness`](tools/harness-plugins/plugins/dsh-extra-harness/README.md) in DSH's **Plugins** page. To install the Antigravity plugin, use Node.js 22.12+ or 20.19.x with `pnpm` and run these commands from the repository root.

```sh
pnpm install
pnpm run build
pnpm run validate:agy

agy plugin install ./tools/harness-plugins/plugins/agy-extra-harness
node ~/.gemini/config/plugins/agy-extra-harness/scripts/side-entry.mjs --install-bin
```

| Plugin | Target harnesses | Capabilities |
| --- | --- | --- |
| [`codex-extra-harness`](tools/harness-plugins/plugins/codex-extra-harness/README.md) | Codex and ACP targets | CLI delegation and independent chat. MCP Apps hosts also offer inline cards, a workbench, files and a transcript viewer. |
| [`agy-extra-harness`](tools/harness-plugins/plugins/agy-extra-harness/README.md) | OpenAI Codex (`codex app-server --stdio`) and ACP-compatible harnesses (`dsh`, `agy`, `opencode`, `codex-acp`, `gemini`, custom `acp.targets`) | 7 MCP subagent delegation tools (`run`, `send`, `steer`, `wait`, `respond`, `inspect`, `cancel`), full-page **Extra Harness** workbench (fresh drafts open empty; opening a companion split from an active left session seeds a removable **Left chat context** pill), **Extra Side Chat** companion pane (`open_side_chat`, seeded by default with recent main-chat messages as a removable **Main chat context** pill — dismiss `×` before sending for zero shared context), standalone zero-context `agx`/`side-extra` terminal REPL (`--new` for a fresh session), generation-fenced `SessionPool` with Portable Context Handoff, live `turn/steer` & `_session/steering`, approval/elicitation bridging, inline cards, and `extra-agents` skill. |
| [`dsh-extra-harness`](tools/harness-plugins/plugins/dsh-extra-harness/README.md) | DeepSeek Harness 0.3.0-rc.4 | Native DSH delegation tools (`extra_run`, `extra_send`, `extra_steer`, `extra_wait`, `extra_inspect`, `extra_cancel`) and `extra-agents` skill, the **Extra Harness** workbench as a DSH sidebar page, and **Extra Side Chat** plus **Extra Files** cards on the DSH right-sidebar Start guide. Extra Side Chat is seeded with a removable DSH chat context. Approval prompts stay user-only, and the calling DSH session caps permissions and workspace. |

- **WSL & Windows cross-environment priority**: Under `runtime="auto"`, WSL prefers same-environment WSL binaries and falls back automatically to current-user Windows installations (`codex.exe`, `.cmd` shims, `%USERPROFILE%\.codex`) with explicit overrides via `~/.config/hagency/harness-plugins.json`.
- **Full plugin reference**: See the [Harness Plugins guide](tools/harness-plugins/README.md#documentation) and [Architecture](tools/harness-plugins/docs/architecture.md).

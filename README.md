# Hagency Kit

Language: English | [简体中文](README.zh-CN.md)

Reusable Agent skills, workflow profiles, prompt snippets, cross-harness subagent plugins, and the `hgc` CLI for AI-assisted software engineering and content workflows.

## Repository layout

| Path | Purpose |
| --- | --- |
| [`skills/`](skills/) | Agent-agnostic `SKILL.md` packages (`analyze-diff`, `diagnose-ai-workflow`, `log-analyzer`; retired skills live under `skills/deprecated/`). |
| [`profiles/`](profiles/) | Scene-specific skill and tool bundle definitions (`dev`, `content`). |
| [`snippets/`](snippets/) & [`agents/`](agents/) | Reusable prompt fragments (`dev`, `content`, `skill`) and specialized agent specs. |
| [`hagency-config.toml`](hagency-config.toml) | Workspace checkout defaults, shared tool declarations (`playwright`, `ffmpeg`, `markitdown`), and external Git skill sources. |
| [`hagency-cleanup.toml`](hagency-cleanup.toml) | Repository cleanup policy (`clean.project_default`) for `hgc file clean`. |
| [`tools/hagency-cli/`](tools/hagency-cli/README.md) | Python CLI (`hgc`) for workspace management, file sync, artifact cleanup, and local model proxying. |
| [`tools/harness-plugins/`](tools/harness-plugins/README.md) | TypeScript runtime and host plugins (`agy-subagent-acp`, `agy-subagent-codex`) for invoking external coding harnesses as stateful, bidirectional subagents across Linux, macOS, Windows, and WSL. |

## Quick start (`hgc`)

Requires Python 3.11+. Install `hgc` from the repository root (`[all]` includes optional SFTP sync and local model-proxy dependencies; omit `[all]` for a lightweight base install):

```sh
uv tool install -e 'tools/hagency-cli[all]'
hgc --help

# List and install workspace skills into ./.agents/skills (or pass --dir / --global)
hgc skill ls --source workspace
hgc skill add workspace:skills/analyze-diff --dry-run
hgc skill add workspace:skills/analyze-diff

# Check declared CLI tools and apply a profile together with its tools
hgc tool ls
hgc source sync --profile dev
hgc profile apply dev --dir /path/to/project --with-tools
```

- **Workspace discovery**: Resolves `-r/--root`, then nearest ancestor with `hagency-config.toml`, then this checkout when installed with `-e`. Non-editable wheel installs require `--root` outside a workspace.
- **Shell completion**: Run `hgc --install-completion` or `hgc --show-completion bash`.
- **Full CLI reference**: See the [Hagency CLI guide](tools/hagency-cli/README.md#documentation) and [Architecture](tools/hagency-cli/docs/architecture.md).

## Workspace skills (`skills/`)

Active skills under `skills/` are agent-agnostic and ready to link via `hgc skill add workspace:skills/<name>`:

| Skill | When to use | What it produces |
| --- | --- | --- |
| [`analyze-diff`](skills/analyze-diff/SKILL.md) | Reviewing git diffs, commit ranges, branch comparisons, or pasted changesets | Release-oriented summaries, categorized change lists, risk notes, testing gaps, and draft release notes. |
| [`diagnose-ai-workflow`](skills/diagnose-ai-workflow/SKILL.md) | Auditing prompts, agent workflows, toolchains, multi-agent setups, or production readiness | Evidence-backed health scores and remediation steps across prompts, context, tools, architecture, safety, and reliability. |
| [`log-analyzer`](skills/log-analyzer/SKILL.md) | Investigating application, server, JSON, CI, or rotated `.gz` logs | Bounded, redacted log sampling that explains error spikes, failure chains, slow requests, and incident timelines. |

Skills archived under `skills/deprecated/` are skipped during normal discovery, completion, and wildcard selection, and are only installed when referenced by exact path.

## Profiles and tools (`profiles/` & `hagency-config.toml`)

Each profile under `profiles/<name>/config.toml` curates skill selectors from `workspace` and external sources declared in [`hagency-config.toml`](hagency-config.toml), and inherits the workspace tool catalog (`playwright`, `ffmpeg`, `markitdown`):

| Profile | Config | Focus |
| --- | --- | --- |
| `dev` | [`profiles/dev/config.toml`](profiles/dev/config.toml) | Refactoring, systematic debugging, TDD, prototyping, codebase design, frontend design, and technical writing. |
| `content` | [`profiles/content/config.toml`](profiles/content/config.toml) | Slide decks, architecture diagrams, concept explainers (`eli5`), writing, and product video workflows. |

Sync a profile's external sources first (`hgc source sync --profile <name>`), then materialize its skills into a project's `.agents/skills` directory (`hgc profile apply <name> -d /path/to/project`, adding `-T` to ensure effective tools; see [Profiles](tools/hagency-cli/docs/workspace/profiles.md) and [Tools](tools/hagency-cli/docs/workspace/tools.md)).

## Harness plugins (`tools/harness-plugins/`)

Requires Node.js 22.12+ (or 20.19+) and `pnpm`. Build, validate, and install the Antigravity subagent plugins from `tools/harness-plugins`:

```sh
cd tools/harness-plugins
pnpm install
pnpm run build
pnpm run validate:agy

agy plugin install ./plugins/agy-subagent-acp
agy plugin install ./plugins/agy-subagent-codex
```

| Plugin | Target harnesses | Capabilities |
| --- | --- | --- |
| [`agy-subagent-acp`](tools/harness-plugins/plugins/agy-subagent-acp/README.md) | ACP-compatible harnesses (`dsh`, `agy`, `opencode`, `codex-acp`, `gemini`, custom profiles) | Persistent multi-turn `SessionPool`, `_session/steering`, `requestPermission` & `elicitation` bridging, `subagent-acp` skill, and `acp-worker` agent. |
| [`agy-subagent-codex`](tools/harness-plugins/plugins/agy-subagent-codex/README.md) | OpenAI Codex (`codex app-server --stdio`) | Native + WSL<->Windows discovery and `WSLENV` bridging, per-turn sandbox mirroring, live `turn/steer`, reverse approval/question RPCs, `subagent-codex` skill, and `codex-worker` agent. |

- **WSL & Windows cross-environment priority**: Under `runtime="auto"`, WSL prefers same-environment WSL binaries and falls back automatically to current-user Windows installations (`codex.exe`, `.cmd` shims, `%USERPROFILE%\.codex`) with explicit overrides via `~/.config/hagency/subagents.json`.
- **Full plugin reference**: See the [Harness Plugins guide](tools/harness-plugins/README.md#documentation) and [Architecture](tools/harness-plugins/docs/architecture.md).

# Agent and cache cleanup

[CLI guide](../../README.md) | [Project artifact purge](purge.md) | [Cleanup rules](cleanup-rules.md)

`hgc file clean` removes obsolete coding-Agent releases, stale staging directories, and files matched by configured `clean.*` rules.

```sh
hgc file clean --dry-run
hgc file clean --agent codex --agent claude
hgc file clean --config ./cleanup.toml --dry-run
hgc file clean -r project_default ./ --dry-run
hgc file clean -r project_default ./ --yes
hgc file clean -r empty_directories ./ --dry-run
```

## Platform support

| Rule source | Linux / WSL | Native Windows | macOS |
| --- | --- | --- | --- |
| Generic `paths`, `project`, `cachedir-tag` rules | Supported | Supported (select explicitly via `--rule` / `-r`) | Unsupported |
| Agent version and staging sources (`codex`, `claude`, `copilot`) | Supported | Unsupported (`unsupported_platform` exit `1`) | Unsupported |

Because builtin automatic rules include Agent sources, running bare `hgc file clean` or `-r auto` on Windows stops before scanning with `unsupported_platform`, lists up to five incompatible rules and sources (with an omitted count and shortened long labels), and exits with status `1` without partially executing supported rules.

`clean.project_default` is defined in this repository's [`cleanup.toml`](../../../../.agents/config/hagency/cleanup.toml), not in packaged `defaults.toml`. A wheel installation without included cleanup rules can use `hgc file purge` for project artifacts or select builtin `clean.empty_directories`; additional `clean` project/path rules require an included or local `cleanup.toml` or `--config`.

## Selecting Agent sources vs rules

- Repeat `--agent codex|claude|copilot` to inspect specific Agent sources without disabling `auto_apply = true` generic path branches (`--agent` and `--rule` are mutually exclusive).
- Inspection reads local files and same-user `/proc` state only — it never launches an Agent or installer and never accesses the network.
- Each Agent source has an independent **60-second scan budget**, checked during traversal, process inspection, and bounded Git queries (operating-system filesystem calls can still block independently of those checkpoints; generic path/project scans are unlimited unless `--scan-timeout` is passed).
- An incomplete source inventory or uncertain process/launcher state skips that entire Agent source; if a single eligible version disappears after a complete inventory, only that candidate is skipped.

## Built-in Agent rules, retention, and installer locks

| Rule ID | Inspected locations and retention invariants |
| --- | --- |
| `clean.codex.versions` | `$CODEX_HOME/packages/standalone/releases` (`CODEX_HOME` defaults to `~/.codex`). Recognizes stable Linux package manifests and legacy standalone layouts. Preserves `current`, `codex` and `codex-code-mode-host` launcher targets (`CODEX_INSTALL_DIR`, default `~/.local/bin`, and `PATH`), `auto-update-version` references, and builds for other platforms (fallback versions must match the current platform). |
| `clean.claude.versions` | Native version files in `~/.local/share/claude/versions`, requiring `~/.local/bin/claude` to identify the active version (`CLAUDE_CONFIG_DIR` changes protected configuration data, not native binary storage). Unverifiable custom launchers stop cleanup for this source. |
| `clean.copilot.versions` | Complete `pkg/universal/<version>/app.js` layouts across `COPILOT_CACHE_HOME`, `${XDG_CACHE_HOME:-~/.cache}/copilot`, `COPILOT_HOME`, and `~/.copilot`. Retention is calculated across all roots (including duplicate versions), protecting the highest complete stable cache version plus direct and recognizable `@github/copilot` launchers; unknown launchers are retained without probing them. |
| `clean.codex.staging` | Direct `.staging.*` directories under standalone `releases`, `openai-bundled.staging-*` under `$CODEX_HOME/.tmp/bundled-marketplaces`, and `marketplace-add-*` / `marketplace-upgrade-*` under `$CODEX_HOME/.tmp/marketplaces/.staging`. Other names and plugin installations are untouched. |

Retention, occupancy, and installer-lock invariants:

- **Version retention**: Retains active/referenced versions, **1 earlier fallback version** (`keep_previous = 1` by default; largest active value wins), and pending newer versions. Prereleases, incomplete releases, and unknown layouts remain protected.
- **Staging age**: Staging directories and **all of their descendants** must have modification times strictly older than 7 days (configurable higher, never lower).
- **Process occupancy**: Running processes, open file descriptors, active working directories, or uncertain `/proc` state prevent removal.
- **Installer synchronization**: **Only Codex standalone uses a verified installer-lock protocol.** Claude and Copilot rely on repeated version/launcher, process/occupancy, and frozen-file checks, which are not a transaction with every external installer. Codex standalone checks the existing installer lock during planning and holds it across revalidation and deletion without ever creating or removing lock files; if the lock file is absent (or an installation uses only the [Codex installer's](https://github.com/openai/codex/blob/main/scripts/install/install.sh) directory-lock fallback), standalone cleanup is conservatively skipped.

## Protected Agent data

Sessions, authentication, configuration, plugin installations, worktree contents, and known Desktop data remain protected in code: custom generic `paths` rules cannot bypass these protections by naming Agent directories, their contents, or a parent directory (`file purge` can still remove qualifying project build artifacts inside Agent worktrees). `XDG_CONFIG_HOME`, `XDG_DATA_HOME`, `XDG_CACHE_HOME`, `CLAUDE_CONFIG_DIR`, `CODEX_HOME`, and `COPILOT_HOME` also identify protected data locations (environment path overrides must be absolute and free of linked components, existing parent traversal is normalized before matching, and symlinked default locations protect their resolved targets too).

# Hagency CLI (`hgc`)

Language: English | [简体中文](README.zh-CN.md)

`hgc` manages Hagency workspaces, skill sources, skills, profiles, CLI tools, online/offline project file transfers, artifact and Agent cleanup, and a local OpenAI-compatible model proxy. Every command supports `--help, -h` offline without network access or side effects, and `hgc --help` links directly to the online guides.

Diagnostics go to `stderr` (yellow for warnings, red for errors on TTYs; set `NO_COLOR` or redirect `stderr` for plain text).

## Installation and Python extras

Requires Python 3.11+. Install from the Hagency Kit repository root:

```sh
# Editable full install (recommended while working in hagency-kit)
uv tool install -e 'tools/hagency-cli[all]'

# Non-editable install
uv tool install 'tools/hagency-cli[all]'
```

| Install target | Included capabilities |
| --- | --- |
| `tools/hagency-cli` (base) | `config`, `ln`, `source`, `skill`, `tool`, `file init/pack/apply/rule/purge/clean`, `service model-proxy stop`, and all `--help` / completion paths |
| `tools/hagency-cli[sftp]` | Adds `paramiko` for `hgc file push`, `pull`, and `sync` |
| `tools/hagency-cli[model-proxy]` | Adds `aiohttp` and `multidict` for `hgc service model-proxy start` and `restart` |
| `tools/hagency-cli[all]` | Installs all optional extras |

> Because `uv tool install` replaces the tool environment's extra selection on reinstall, prefer `[all]` (`uv tool install -e 'tools/hagency-cli[all]'`) whenever you use both SFTP sync and the model proxy.

## Command tree and aliases

```text
hgc ln -s TARGET [DEST]
hgc source (s)   list|show|add|remove|sync
hgc skill        add|list|check
hgc tool         list|check|add|remove|install|upgrade|uninstall
hgc config (c)   init|list|show|include|exclude|add|remove|apply
hgc file         push|pull|sync|init|pack|apply|rule|purge|clean
hgc service      model-proxy start|stop|restart
```

| Scope | Canonical -> Aliases |
| --- | --- |
| Root groups | `source -> s`, `config -> c` |
| Common subcommands | `list -> ls`, `add -> a`, `remove -> rm`, `install -> i` |
| `skill` | `add -> a, install, i` |
| `tool` | `upgrade -> update, u` |
| `config` | `include -> add, a`; `exclude -> remove, rm`; `apply -> install, i` |

`--help` and shell completion include every alias. Note that `source sync` updates external Git skill checkouts (and has no `--install/-i` or `--update/-u` flags), whereas `file push`, `pull`, and `sync` synchronize project files over SFTP.

## Quick workflows

Option aliases are case-sensitive: `hgc skill list -S cursor/plugins -P dev` selects a source (`--source, -S`) and a profile (`--profile, -P`). SFTP uses `--profile, -p` and `--port, -P`; the proxy uses `--port, -p`.

```sh
# Discover and install skills
hgc config include .
hgc skill ls --source hagency-kit
hgc skill add hagency-kit:skills/analyze-diff --dry-run
hgc skill add hagency-kit:skills/analyze-diff

# Sync profile sources and materialize skills + tools into a project
hgc source sync --profile dev
hgc config apply -P dev --dir ./my-project --with-tools
hgc skill check -d ./my-project
hgc tool check -P dev --strict

# Create cross-platform links (PowerShell junctions for directories on Windows, symlinks elsewhere)
hgc ln -s ../assets ./public

# Print the shell completion script
hgc --install-completion
hgc --show-completion bash
```

- **`hgc ln -s TARGET [DEST]`**: Defaults `DEST` to `.`, placing a link named after `TARGET` inside an existing directory and resolving relative `TARGET` paths from the final link's parent directory. On native Windows (including PowerShell and Git Bash), directory targets use PowerShell junctions (target must exist) and file targets use symlinks (requires Developer Mode or an elevated shell); POSIX and WSL use symlinks and allow dangling targets.
- **Shell completion**: Covers commands, aliases, options, directories, and locally available source, profile, skill, and selector values. Completion respects workspace discovery and `--checkout-dir`; missing, invalid, unreadable, or unsynced workspace data is silently omitted.

## Documentation

### Core and configuration

| Guide | Topics |
| --- | --- |
| [Configuration and directories](docs/configuration.md) | XDG persistence paths, workspace discovery, `config.toml` & profile schemas, and skill destinations. |
| [Troubleshooting](docs/troubleshooting.md) | Common failure symptoms, `--dry-run` behavior across command families, and exit codes. |

### Workspace, skills, profiles, and tools

| Guide | Topics |
| --- | --- |
| [Sources](docs/workspace/sources.md) | Register, inspect, slice-sync, `--reanchor`, and remove local or Git skill sources. |
| [Skills](docs/workspace/skills.md) | Discover `SKILL.md` entries, archive rules, shortcut URL/path acquisition, and duplicate-name resolution. |
| [Configuration commands](docs/workspace/config.md) | Author reusable skill/tool bundles and apply them with link/copy modes and `--with-tools`. |
| [Tools](docs/workspace/tools.md) | List declarations offline, check executable and receipt health with `hgc tool check`, and manage installations. |

### File transfer and cleanup

| Guide | Topics |
| --- | --- |
| [SFTP file sync](docs/files/sftp-sync.md) | Initialize `.vscode/sftp.json` and run one-way or bidirectional SFTP transfers and `--git-changed` uploads. |
| [Offline sync bundles](docs/files/sync-bundles.md) | Pack, SHA-256-verify, and apply portable ZIP snapshots or Git patches offline. |
| [Project artifact purge](docs/files/purge.md) | Scan and delete rebuildable project caches and artifacts with depth, root, and verification guards. |
| [Agent and cache cleanup](docs/files/clean.md) | Prune obsolete Codex, Claude Code, and Copilot releases, staging dirs, and rule-selected files. |
| [Cleanup rules](docs/files/cleanup-rules.md) | Author `cleanup.toml` match expressions, size/media filters, cascades, and frozen-plan checks. |

### Services and architecture

| Guide | Topics |
| --- | --- |
| [Local model proxy](docs/services/model-proxy.md) | Configure OpenAI Responses/Chat bridging, loopback daemon lifecycle, hooks, and JSONL debug traces. |
| [Architecture](docs/architecture.md) | Microkernel, plugin manifest/lifecycle, service graph DAG, capability registries, and Python extras. |
| [Development](docs/development.md) | Module ownership map, help maintenance rules, transport/filesystem invariants, and release validation. |

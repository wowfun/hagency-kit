# Configuration and directories

[CLI guide](../README.md) | [Sources](workspace/sources.md) | [Skills](workspace/skills.md) | [Profiles](workspace/profiles.md) | [Tools](workspace/tools.md)

## User persistence directories

Windows, macOS, Linux, and WSL follow identical XDG directory rules. An XDG variable names the base directory, and Hagency appends the lowercase `hagency` subdirectory itself:

| Content | Path | Default when XDG variable is unset, empty, or relative |
| --- | --- | --- |
| Saved purge scan roots | `$XDG_CONFIG_HOME/hagency/space-purge-paths` | `~/.config/hagency/space-purge-paths` |
| Tool installation receipts | `$XDG_STATE_HOME/hagency/tools/installs.sqlite3` | `~/.local/state/hagency/tools/installs.sqlite3` |
| Model proxy state, lock, service log, and debug traces | `$XDG_STATE_HOME/hagency/model-proxy/<config-hash>/` | `~/.local/state/hagency/model-proxy/<config-hash>/` |

Resolution and legacy-state rules:

- XDG environment variables must hold platform-valid absolute paths (drive-qualified such as `D:/xdg/state` or UNC paths on Windows; `/...` on POSIX).
- Relative values, `~/...`, and unexpanded shell expressions (`$HOME/...`) are ignored in favor of the default path.
- Directories are created lazily only when writing state or configuration.
- Legacy `AppData` / `Application Support` locations and `HAGENCY_STATE_HOME` are no longer used. Old contents are neither read nor migrated nor deleted; stop any existing model-proxy worker with the previous version before switching its state location.

## Workspace root discovery

Workspace commands (`source`, `skill`, `tool`, `profile`, and `service model-proxy` without `--config`) locate the Hagency root in this order:

1. Explicit `-r` / `--root PATH`, which must contain `hagency-config.toml`.
2. The invocation directory and its ancestors, selecting the nearest `hagency-config.toml`.
3. For editable installations only, the Hagency Kit checkout root if `hagency-config.toml` exists there.

Wheel installations have no installation-directory fallback and require `--root` when run outside a workspace.

### Commands that do not use workspace discovery

- **`hgc init`**: Always initializes its explicit `--root` or the invocation directory, creating the directory if needed. Overwriting an existing `hagency-config.toml` requires `--force` and replaces the entire file; `--dry-run` prints the planned TOML without writing.
- **`hgc ln`**: Operates directly on `TARGET` and `DEST` relative to the invocation directory.
- **`hgc file init/push/pull/sync/pack/apply`**: Operate on the invocation directory or project `--root` directly without requiring `hagency-config.toml`.
- **`hgc file purge` / `clean` / `rule`**: Resolve [cleanup rules](files/cleanup-rules.md) (`--config` or nearest workspace `hagency-cleanup.toml`) independently from [purge scan roots](files/purge.md).
- **`hgc service model-proxy start|stop|restart --config PATH`**: Operates directly on the given proxy config file without a workspace.

## Workspace configuration (`hagency-config.toml`)

```toml
[defaults]
checkout_dir = "~/Projects/references"
checkout_dir_windows = "/d/Projects/references"
depth = 1
remote_name = "origin"
remote_ref = "main"

[tool.playwright]
install = ["pnpm", "npm"]

[tool.markitdown]
install = ["uv"]
package = "markitdown[pdf,docx,pptx]"

[source.local-skills]
path = "./skills"

[source.example.remote]
url = "https://github.com/owner/repo.git"
ref = "main"
```

### `[defaults]` and `[source.<name>]`

- **Built-in `workspace` source**: Represents the Hagency root itself and needs no `[source]` entry.
- **Checkout paths**: `[source.<name>].path` sets an explicit local or checkout directory (relative paths resolve from the Hagency root). When omitted on a remote source, the checkout path is `<base>/<source-name>`, choosing `<base>` in order: CLI `--checkout-dir` -> `checkout_dir_windows` (native Windows only) -> `checkout_dir` (WSL and POSIX). There is no separate Windows CLI flag (`--checkout-dir` overrides both on the command line). Native Windows normalizes Git Bash paths such as `/d/Projects/references` to `D:/Projects/references`.
- **Git defaults**: `remote_name` defaults to `"origin"` and `remote_ref` defaults to `"main"`; per-source `remote.name` and `remote.ref` override them. `depth` sets the default shallow clone/fetch depth (`hgc init` writes `depth = 1`, while omitting `depth` from an existing config leaves it unset unless `source sync --depth` is passed).

### `[tool.<name>]`

Declares workspace-wide tools inherited by all profiles; see [Tools](workspace/tools.md) for fields and platform installers.

## Profile configuration (`profiles/<name>/config.toml`)

```toml
name = "review"
description = "Review changes"

[skill.workspace]
include = ["skills/analyze-diff"]
exclude = []

[tool.ffmpeg]
version = ">=7,<10"
```

- Each `[skill.<source>]` table selects a registered source or `workspace`.
- `include` and `exclude` hold source-relative skill or subtree selectors (the part after `:` in `hgc skill ls` output) and must remain inside the source root. Omitting `include` selects all active skills in that source prior to `exclude`.
- Optional `[tool.<name>]` tables override workspace tool fields or set `enabled = false` to exclude an inherited tool from the profile.

## Skill installation destinations

Skill installation destinations (`skill add` and `profile apply`) resolve from the **invocation directory**, independent of `--root`:

| Option | Resolved destination |
| --- | --- |
| *(omitted)* | `./.agents/skills` |
| `-d` / `--dir DIR` | `DIR/.agents/skills` |
| `-p` / `--path PATH` | `PATH` (exact container; each skill is linked directly inside `PATH`) |
| `--global` (`skill add` only) | `~/.agents/skills` |

`-p/--path`, `-d/--dir`, and `--global` are mutually exclusive. Note that running `profile apply` from `$HOME` without destination flags resolves `./.agents/skills` to `~/.agents/skills`; pass `--dir` or `--path` explicitly in scripts.

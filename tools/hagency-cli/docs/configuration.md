# Configuration and directories

[CLI guide](../README.md) | [Sources](workspace/sources.md) | [Skills](workspace/skills.md) | [Configuration commands](workspace/config.md) | [Tools](workspace/tools.md)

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

## Configuration nodes

The global node is `$XDG_CONFIG_HOME/hagency` (default `~/.config/hagency`).
The first business command atomically initializes its missing `config.toml` with
`include = []`. Help and shell completion do not initialize any directories.
The nearest ancestor containing `.agents/config/hagency/` supplies the local
workspace node. Installation location does not affect discovery.

Each node can contain `config.toml`, `cleanup.toml`, `model-proxy.toml`,
`hooks/`, `.env` and child nodes under `profiles/<name>/`. An include entry names
a workspace or a config directory. Paths in a workspace are relative to its
root; paths in standalone and global nodes are relative to the config directory.
Profile nodes inherit their parent's path anchor, including for their own includes.

`hgc` expands global includes depth-first in declaration order, then the global
node, then local includes and the local node. With `-P NAME`, all matching profile nodes and their includes load **after every base layer**, in base-layer order. Cycles are errors.
A repeated physical directory keeps only its last (highest priority) position.

### Merging `config.toml`

`name`, `description`, `include`, `defaults`, `source`, `skill`, and `tool`
are the supported top-level keys. Later layers override earlier ones:

- Defaults merge by field. Relative checkout paths bind to the declaring node
  before merging. Remote sources without explicit paths use the final defaults.
- A workspace contributes a local source whose ID is its own `name`, or its directory name if omitted and valid. Set `name` to keep selectors stable across folder renames. If two workspaces contribute the same ID, the later one wins and the CLI names both in a warning. Explicit source tables override it. Sources of the same kind merge
  by field (including remote fields); switching between local and Git replaces
  the declaration. Relative paths and local Git addresses use the declaring anchor.
- Each skill selector table replaces the previous table for that source. Tool
  declarations merge by field; arrays replace arrays. `enabled = false` masks
  an inherited source, selection, or tool; a higher layer can re-enable it.
- [Cleanup rules](files/cleanup-rules.md) and [proxy providers](services/model-proxy.md)
  use the same node order.

### Write targets

`--global`, `--root WORKSPACE` and `--config DIR` select mutually exclusive
targets. Source and tool edits and new sources registered by `skill add` default
to the nearest local workspace, otherwise the global node. `config include` and `exclude` always default to global (`--global`)
even inside a workspace, so the implicit included-node `-P` lookup below applies to source, skill, and tool edits rather than `config include`/`exclude`. For `skill add -g` (without `-P`), new registrations go into the global node and skills install under `~/.agents/skills`. With `-P NAME`, `skill add` reads the profile's declared skills without writing configuration, so `-g` selects only `~/.agents/skills` and may be combined with `-r` or `-c`.
Included nodes are never implicit base-layer targets. With `-P NAME` and no explicit target:

- the default node's `NAME` profile is edited if it exists;
- otherwise the one existing `NAME` profile among the nodes the default node includes, directly or transitively, is edited. The global node is not included by a workspace unless it says so. Several candidates are an error that lists them for `-c`;
- otherwise source, skill and tool edits create the profile in the default node. Reads still require an existing profile.
See [config commands](workspace/config.md) for initialization and application.

```toml
[defaults]
checkout_dir = "~/Projects/references"
checkout_dir_windows = "/d/Projects/references"
remote_name = "origin"
remote_ref = "main"

[tool.playwright]
install = ["pnpm", "npm"]
post_install_args = ["install-deps", "chromium"]

[tool.gh]

[tool.markitdown]
install = ["uv"]
package = "markitdown[pdf,docx,pptx]"

[source.local-skills]
path = "./skills"

[source."owner/repo".remote]
url = "https://github.com/owner/repo.git"
ref = "main"
```

### `[defaults]` and `[source.<name>]`

- **Repository IDs**: By default a Git source is keyed by `owner/repo`, preserving the spelling of the URL's last two path components and removing a trailing slash and `.git`. HTTPS, SSH and `git@host:owner/repo.git` use the same naming rule. Use an explicit source ID (`--name internal-toolkit` or `--name gitlab/acme/toolkit`, for example) to distinguish hosts or nested groups with the same final two components. Reuse is based on the remote URL and ref. Pure local directory sources keep their chosen names.
- **Checkout paths**: Git checkouts live at `<base>/<source-id>`, choosing `<base>` in order: CLI `--checkout-dir` -> `checkout_dir_windows` (native Windows only) -> `checkout_dir`. An explicit `[source.<name>].path` takes precedence and must end in the full source ID for Git sources; local directory sources may use any path. Native Windows normalizes Git Bash paths such as `/d/Projects/references` to `D:/Projects/references`.
- Existing checkouts can be reached through symlinks or Windows junctions. For a first clone, components of the source ID beneath the checkout base cannot redirect into another location.
- **Git defaults**: `remote_name` defaults to `"origin"` and `remote_ref` defaults to `"main"`; per-source `remote.name` and `remote.ref` override them. Omit `depth` for full history (new checkouts are blobless); set a positive `depth` to truncate history. See [synchronizing checkouts](workspace/sources.md#synchronizing-checkouts-source-sync).

### `[tool.<name>]`

Declares workspace-wide tools inherited by all profiles; see [Tools](workspace/tools.md) for fields and platform installers.

## Profile configuration (`profiles/<name>/config.toml`)

```toml
name = "review"
description = "Review changes"

[skill.hagency-kit]
include = ["skills/analyze-diff"]
exclude = []

[tool.ffmpeg]
version = ">=7,<10"
```

- Each `[skill.<source>]` table selects a registered source.
- `include` and `exclude` hold source-relative skill or subtree selectors (the part after `:` in `hgc skill ls` output) and must remain inside the source root. Omitting `include` selects all active skills in that source prior to `exclude`.
- Optional `[tool.<name>]` tables override workspace tool fields or set `enabled = false` to exclude an inherited tool from the profile.

## Skill installation destinations

Skill installation destinations (`skill add` and `config apply`) resolve from the **invocation directory**, independent of `--root`:

| Option | Resolved destination |
| --- | --- |
| *(omitted)* | `./.agents/skills` |
| `--dir, -d DIR` | `DIR/.agents/skills` |
| `--path, -p PATH` | `PATH` (exact container; each skill is linked directly inside `PATH`) |
| `--global, -g` (`skill add` only) | `~/.agents/skills` |

For `skill add`, `--path`, `--dir`, and `--global` are mutually exclusive (in `-P` profile mode, `--global` affects only the destination and may be combined with `--root` or `--config`). For `config apply`, `--global` selects the configuration independently of the destination.

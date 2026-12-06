# Configuration commands

`hgc config` (alias `c`) manages [configuration nodes](../configuration.md).

```sh
hgc config init -r ./my-project
hgc config include ./my-project
hgc c ls --profiles
hgc config show -P dev
hgc config apply -P dev --dir ./project --dry-run
```

- `init` creates a workspace node in the current directory or `-r DIR`.
  `-g` selects global, `-c DIR` selects a standalone node, and `-P NAME`
  initializes a profile. Overwriting `config.toml` requires `--force`.
- `include` (`add`, `a`) mounts one or more workspace or config directories.
  `exclude` (`remove`, `rm`) unmounts them. The default write target is global.
  Include validates targets and rejects cycles before writing. If a mount disappears, run `config exclude` on the node that declares it. Both commands preserve unrelated tables and comments. Configuration writers share one lock under `$XDG_STATE_HOME/hagency`; include preflight and publication hold that same lock so concurrent mounts cannot introduce a cycle.
- `list` (`ls`) prints the ordered layer chain with node kind, directory,
  existing files and profile names. `--profiles` lists available profiles,
  their descriptions and selected source IDs without scanning checkouts. Use `show -P NAME` to diagnose selections.
- `show` prints effective TOML, with source and selector diagnostics on stderr.
  `--files` lists the participating files. Select the stack with `-g`, `-r`
  or `-c`; add `-P NAME` to inspect a profile overlay.
- `apply` (`install`, `i`) validates effective `[skill.*]` selections and
  installs them into `./.agents/skills`, `DIR/.agents/skills` with `-d DIR`
  or the exact `-p PATH`. `--checkout-dir` overrides the checkout base.
  A missing checkout or invalid selector fails before skill installation.

`init`, `include`, `exclude` and `apply` accept `-n/--dry-run`: they preview
the requested change. First-run global initialization still applies except when previewing initialization of the global node itself.

## Materialization and tool installation


- **Link modes**: Defaults to `symlink` on POSIX/WSL and `junction` on native Windows. Pass `--copy, -cp` or `--link-mode copy` for independent directory copies (`--copy` cannot be combined with `--link-mode`). Independent target directories are never overwritten; existing links of the chosen mode may be retargeted, and unselected skills stay in place. `apply` does not track or prune installations.
- **Tools (`--with-tools, -T`)**: After installing skills, Hagency attempts every enabled tool in the effective [tool catalog](tools.md) and reports failures together. `--install-dir` sets the tool installation root independently of `--dir`/`--path` and requires `--with-tools`.

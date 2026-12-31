# Configuration commands

`hgc config` (alias `c`) manages [configuration nodes](../configuration.md).

```sh
hgc config init -r ./my-project
hgc config include ./my-project
hgc c a -t profile dev
hgc c a -P dev archify:archify archify:archify-pr
hgc c rm -P dev archify:archify-pr -n
hgc c a -t tool -P dev ffmpeg --version ">=7,<10"
hgc config add https://github.com/openartifactsai/open-artifacts/tree/main/skills/open-artifacts
hgc c ls --profiles
hgc config show -P dev
hgc config apply -P dev --dir ./project --dry-run
```

- `init` creates a workspace node in the current directory or `-r DIR`.
  `-g` selects global, `-c DIR` selects a standalone node, and `-P NAME`
  initializes a profile. Overwriting `config.toml` requires `--force`.
- `include` mounts one or more workspace or config directories.
  `exclude` unmounts them. The default write target is global.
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

`init`, `include`, `exclude`, `add`, `remove` and `apply` accept `-n/--dry-run`: they preview
the requested change. First-run global initialization still applies except when previewing initialization of the global node itself.

## Editing objects (`add` / `a`, `remove` / `rm`)

`--type/-t` selects the object kind, defaulting to `skill`. `--profile/-P NAME` selects the writable profile layer; without it the edit goes to the base layer. The default [write target](../configuration.md#write-targets) is the nearest workspace, otherwise global. `-r`, `-c` and `-g` explicitly select a workspace, standalone config, or global node. A preview shows the target and proposed changes. These commands edit declarations; they do not fetch, install, uninstall, or apply them.

| Type | Object and behavior |
| --- | --- |
| `skill` | One or more `SOURCE:selector` references or bare skill names, applied in one edit. Unique repository short names expand to full IDs in TOML. A bare name resolves like [`skill add`](skills.md) and is stored as its exact selector; removal also matches stored `include` selectors by last path component and, among several sources, keeps those whose current selection covers the skill. Quote `'SOURCE:*'` to select or deselect the entire source. Removing a skill covered by a wildcard or subtree adds an exclusion; removing the last explicit selection never turns into “select all”. An inherited selection is copied into the writable layer only when it changes. Named removals can clean stale selectors without a checkout. An individual addition beneath a broader exclusion that cannot be represented without changing other rules is refused. |
| `source` | Register one Git URL, `ID --url URL`, or `NAME --path DIR` using the [source registration options](sources.md#registering-sources-source-add--a). Removal deletes a local-only declaration or masks an inherited source and refuses to leave selection references dangling. The checkout stays on disk. |
| `tool` | Declare or edit one tool using the [tool fields](tools.md#catalog-schema-and-profile-inheritance). Only supplied fields are changed. Removal deletes a local-only declaration or masks an inherited tool. |
| `profile` | Create or remove the named profile directory in the selected node. The positional name identifies the profile; do not combine this type with `-P`. Removing a profile with files other than `config.toml` requires `--force`. Other nodes' profiles of the same name are untouched. |

`config add` also accepts GitHub `https://github.com/OWNER/REPO/tree/REF/SKILL-PATH` URLs directly, including in a batch of skill references. It records the exact source-relative path, reuses a matching source and ref, or writes the new Git source and selection together. Resolution is offline: an existing registration can identify a slash-containing ref; otherwise encode slashes in the ref as `%2F`. `--checkout-dir` also selects the checkout base for skill completion and validation without changing existing declarations. New sources use the configured checkout base or `--checkout-dir`; if neither is set, an implicit URL registration uses `.references/OWNER/REPO` relative to the declaring node's path anchor. Use `source sync` when ready to fetch.

## Materialization and tool installation


- **Link modes**: Defaults to `symlink` on POSIX/WSL and `junction` on native Windows. Pass `--copy, -cp` or `--link-mode copy` for independent directory copies (`--copy` cannot be combined with `--link-mode`). Independent target directories are never overwritten; existing links of the chosen mode may be retargeted, and unselected skills stay in place. `apply` does not track or prune installations.
- **Tools (`--with-tools, -T`)**: After installing skills, Hagency installs every enabled tool in the effective [tool catalog](tools.md) in topological `depends_on` order; if a prerequisite fails, dependents are skipped while independent tools still run, and all failures are reported together. `--install-dir` sets the tool installation root independently of `--dir`/`--path` and requires `--with-tools`.

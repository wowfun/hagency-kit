# Profiles

[CLI guide](../../README.md) | [Configuration](../configuration.md) | [Sources](sources.md) | [Skills](skills.md) | [Tools](tools.md)

`hgc profile` (alias `p`) defines reusable skill and tool selections under `profiles/<name>/config.toml` and materializes them into project skill containers.

```sh
hgc profile add review --description "Review changes" -AS workspace:skills/analyze-diff
hgc profile update review -AS workspace -i skills/log-analyzer --dry-run
hgc profile update review -AS workspace -i skills/log-analyzer
hgc profile show review
hgc profile list
hgc source sync --profile review
hgc profile apply review --dir ./project -T --dry-run
hgc profile apply review --dir ./project -T
```

## Creating and editing profiles (`add` / `a`, `update` / `u`, `remove` / `rm`)

- **`profile add NAME`**: Creates `profiles/NAME/config.toml` (leaving `[skill]` empty if `--add-skill` / `-AS` is omitted). Every profile automatically inherits workspace `[tool.*]` declarations.
- **`profile update NAME`**: Edits `description` and/or `[skill.<source>]` entries. At least one change is required; `-AS` (`--add-skill`) and `-RS` (`--remove-skill`) are mutually exclusive.
  - **Adding/merging (`-AS`)**: Accepts a source name (`workspace` or registered source), a unique discovered skill name, or `SOURCE:selector` (ambiguous bare skill names require an explicit `SOURCE:selector` reference). `--include`/`-i` and `--exclude`/`-e` are repeatable and require `-AS`; `--replace` also requires `-AS` and rewrites that source's table instead of merging. Exact skill references infer their `include` selector automatically, and an exact archive path selector is usable with a warning. A directory selector can include multiple skills. Adding an exact archive path preserves an existing wildcard alongside that path. Referenced remote sources must be synced locally so selectors can be validated.
  - **Removing (`-RS`)**: Removes a whole `[skill.<source>]` entry or an included selector (adding an `exclude` entry automatically when removing one skill from a wildcard `*` selection that still exists on disk). Even missing/deleted sources or selectors can be removed cleanly.
- **`profile remove NAME`**: Deletes the `profiles/NAME/` directory without touching installed skills or source checkouts.
- Editing or removing profile configs never mutates already applied target directories; all three commands support `--dry-run`.

## Inspecting profiles (`list` / `ls`, `show`)

- **`profile list`** prints tab-separated `name`, `description`, and comma-joined source names.
- **`profile show NAME`** prints the saved `config.toml` text.
- Both validate saved source and selector references locally and emit stderr warnings identifying the profile, source, and selector (for example, unsynced checkouts or archived skills). Use `hgc skill list --profile NAME` to expand individual matched skill references.

## Applying profiles (`apply` / `install` / `i`)

`profile apply NAME` validates every `include` and `exclude` selector across all referenced sources before writing (reporting all problems together and exiting `1` if any source checkout is missing or invalid, including under `--dry-run`). An explicitly selected archived skill can still be applied.

```sh
hgc profile apply review
hgc profile apply review --path ./custom/skills --root ./kit
hgc profile apply review --dir ./project -cp
hgc profile apply review --dir ./project --link-mode junction
hgc profile apply review --dir ./project --with-tools --install-dir ./tools
```

### Destinations and duplicate-name conflicts

- Destinations follow [Skill installation destinations](../configuration.md#skill-installation-destinations) (`./.agents/skills` by default, `--dir/-d`, or `--path/-p`), printed as `Skills destination: ...` before per-skill actions.
- Same-name collisions across included skills use the [duplicate-name resolution rules](skills.md#duplicate-name-resolution): intra-source non-plugin preference applies both when resolving bare names/selectors during `profile add/update` and during `profile apply` (while `skill list` discovery still lists all copies). Remaining conflicts prompt for the current run in a TTY without modifying the saved profile, show automatically selected paths and unresolved ties without prompting in `--dry-run`, or fail with a selector-narrowing hint in non-TTY runs.

### Materialization and tool installation

- **Link modes**: Defaults to `symlink` on POSIX/WSL and `junction` on native Windows. Pass `-cp` or `--link-mode copy` for independent directory copies (`-cp` cannot be combined with `--link-mode`). Independent target directories are never overwritten; existing links of the chosen mode may be retargeted, and unselected skills stay in place. Profile application has no state tracking or pruning, and installation is not transactional.
- **Profile tools (`--with-tools` / `-T`)**: After skill materialization succeeds, Hagency installs every enabled tool in the profile's effective [tool catalog](tools.md). `--install-dir` sets the tool installation root independently of `--dir`/`--path` and requires `-T`/`--with-tools`. Every selected tool is attempted before reporting any aggregated failures.

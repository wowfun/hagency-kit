# Project artifact purge

[CLI guide](../../README.md) | [Agent and cache cleanup](clean.md) | [Cleanup rules](cleanup-rules.md)

`hgc file purge` discovers and permanently deletes rebuildable project artifacts (dependency folders, build/test outputs, tool caches, directories marked with a valid `CACHEDIR.TAG`, and any ordinary files matched by configured `purge.*` rules) on **Linux, WSL, and native Windows**.

```sh
hgc file purge --dry-run
hgc file purge
hgc file purge ~/Work/client-a ~/scratch/project-b
hgc file purge ./project --recursive --dry-run
hgc file purge ./project -r temp-files -r artifacts -R --dry-run
hgc file purge ./project -r artifacts -y
hgc file purge ./cache --include-unverified --dry-run
hgc file purge --paths
```

## Scan-root precedence and `--paths`

Purge selects scan roots in strict precedence order:

1. **Positional `PATH...` arguments**: Used for that invocation only, replacing saved and automatic roots. Scan roots are not restricted to the invoking user's own projects; choose roots that match the intended scope.
2. **Saved user path file** (`$XDG_CONFIG_HOME/hagency/space-purge-paths`, default `~/.config/hagency/space-purge-paths`; see [XDG rules](../configuration.md#user-persistence-directories)): Used when non-empty. Blank lines and `#` comments are ignored; each remaining line must be an absolute or `~` path.
3. **Automatic discovery**: Used when no positional paths are given and the saved path file is absent or empty. Checks existing `~/www`, `~/dev`, `~/Projects`, `~/GitHub`, `~/Code`, `~/Workspace`, `~/Repos`, `~/Development`, `~/.codex/worktrees`, and `~/.claude/worktrees`, plus direct children of `$HOME` that contain project markers within two levels (never system or cloud-storage roots).

Run `hgc file purge --paths` on its own — it is mutually exclusive with `PATH`, `--dry-run`, `--recursive`, `--include-unverified`, `--config`, `--rule`, `--scan-timeout`, and `--yes` — to edit the saved path file in `$VISUAL` -> `$EDITOR` -> platform default (`notepad.exe`, `open -W -t`, or `vi`) and inspect which roots exist.

Use repeatable `-r` / `--rule` (and `--config`) to select specific `purge.*` rules or combine them with `auto`; see [Cleanup rules](cleanup-rules.md#inspecting-rules-and-selecting-rules).

## Traversal depth and verification gates

- **Depth limit**: Defaults to **depth 6** (scan root = depth 0); `-R` / `--recursive` removes the depth cap. Traversal deduplicates directory identities, prunes child mount points (including Linux bind mounts), and never descends inside matched whole-directory candidates. Configured rules can also select ordinary files, so always inspect the exact candidate paths in the preview.
- **Verified project context (default)**: Candidates must match an enabled `purge.*` rule or valid `CACHEDIR.TAG`, carry enclosing project marker evidence (including Composer confirmation for `vendor/` and `.NET` confirmation for `bin/`), and pass Git/filesystem safety checks. Without `--include-unverified`, protection messages state the missing evidence.
- **Unverified opt-in (`--include-unverified`)**: Admits rule-matched targets lacking enclosing project markers, non-Composer `vendor/`, and non-`.NET` `bin/`, labeling each in preview (`project context unverified` / `artifact purpose unverified`). `--include-unverified` changes neither automatic root discovery nor the depth limit (pass explicit `PATH...` and `-R` as needed). Unverified items are never preselected by age; select them manually in the TUI or combine `--include-unverified --yes`.

## Interactive review, `--yes`, and `--dry-run`

| Environment / Flags | Behavior |
| --- | --- |
| TTY, default | Opens Questionary multi-select (verified items strictly older than 7 days preselected; recent/unverified items unchecked), prints selected paths, then requires a second confirmation defaulting to **No**. |
| TTY + `--dry-run` | Opens multi-select and prints the preview for chosen items, skipping the destructive confirmation and performing no deletions. |
| Non-TTY, without `--yes` | Skips TUI and prints a read-only preview of all candidates with their default selection status (even without `--dry-run`). |
| `--yes` (`-y`) | Selects every eligible candidate (including recent items) and deletes without prompts in both TTY and non-TTY runs. Exclusions, `min_age_days`, Git/link/mount/ownership protections, and deletion-time frozen-plan checks still apply. |
| `--yes --dry-run` | Previews all eligible candidates non-interactively without prompts or deletions. |

## Permanent deletion and protections

Purge permanently unlinks files rather than moving them to system Trash/Recycle Bin. Code-level protections cannot be disabled in TOML and unconditionally exclude:

- Candidates containing Git-tracked files (including nested Git repositories with tracked files; untracked Git worktrees remain eligible if matched)
- On systems with effective user IDs, any candidate containing a foreign-owned entry (protecting the entire candidate)
- Symlinks, Windows junctions, reparse points, and mount points
- Zero-byte estimated directories matched solely by builtin `purge.artifacts` or `purge.cachedirs` (explicit custom rules may select them)
- Global Xcode `DerivedData` and protected [Agent data directories](clean.md#protected-agent-data)

The selected size is an estimate and can include files with hard links outside the selection. The execution summary reports removal, skip, and failure counts. Before removing each candidate, purge revalidates the frozen plan and rules signature (see [Cleanup rules](cleanup-rules.md#rule-discovery-and-frozen-plan-revalidation)). Changed candidates are skipped and newly discovered targets are never added. If an I/O error interrupts a removal partway through, purge reports the error and any retained `.hagency-cleanup-*` quarantine path (protected from subsequent automatic cleanup for manual inspection), continues remaining selections, and exits `1`.

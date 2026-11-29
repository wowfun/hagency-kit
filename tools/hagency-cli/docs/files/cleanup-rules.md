# Cleanup rules

[CLI guide](../../README.md) | [Project artifact purge](purge.md) | [Agent and cache cleanup](clean.md) | [Architecture](../architecture.md)

`hgc file purge`, `file clean`, and `file rule` share `CleanupRule`, `CleanupCandidate`, `CleanupPlan`, `CleanupReport`, `CleanupUI`, and `CleanupSelectionError` in `files/cleanup`. Effective rules merge registered rule packs from `CleanupRulePackRegistry` (starting with packaged [`defaults.toml`](../../src/hagency_cli/files/cleanup/defaults.toml)) with **at most one** repository or explicit override file named [`hagency-cleanup.toml`](../../../../hagency-cleanup.toml) (placed beside `hagency-config.toml` and intended for Git tracking).

## Rule discovery and frozen-plan revalidation

### Configuration discovery and file-trust checks

1. **File selection**: `--config PATH` selects an explicit TOML file (a missing explicit file or invalid discovered file stops before scanning). Without `--config`, Hagency checks the nearest current-directory ancestor containing `hagency-config.toml` (or the editable checkout root) without parsing `hagency-config.toml` business contents. Wheel installations outside a workspace and workspaces without `hagency-cleanup.toml` use builtins.
2. **Target independence**: Rule discovery never searches `PATH...` arguments, saved `space-purge-paths`, or `~/.config`. Selected TOML files are trusted configuration and may be symlinks; relative `within` paths resolve against the selected file's containing directory (even when that file is a symlink), and `~` expands to home.
3. **Bounded atomic read**: Rule files must be regular files up to **1 MiB**. Each read compares descriptor `fstat` metadata (including `st_ctime_ns`) before and after reading (`FAIL_CLOSED` on concurrent modification) and records a `ConfigSignature`:
   - **POSIX**: `st_dev`, `st_ino`, `st_mode`, `st_size`, `st_mtime_ns`, `st_ctime_ns`, and SHA-256.
   - **Windows**: `st_dev`, `st_ino`, `st_mode`, `st_size`, `st_mtime_ns`, creation time (`st_birthtime_ns` when available, otherwise `0` to avoid incompatible `stat()`/`fstat()` `ctime` semantics), and SHA-256.
4. **Pre-deletion config recheck**: Before deleting, `configuration_unchanged()` rechecks every loaded rule pack and override file (re-reading bounded bytes and verifying SHA-256 on Windows or zero-inode filesystems without re-parsing TOML). If any rule file changed, disappeared, or appeared after an initially missing file, deletion stops and requires a fresh preview.

### Scope, ownership, and frozen-plan safety invariants

- **Code-enforced safety**: Safety checks are enforced in code and **cannot be disabled in TOML**.
- **Scope and ownership**: Explicit scan roots and custom `within` roots may lie outside `$HOME` (including `/home`) and are **not** restricted to the invoking user's own projects — choose roots that match the intended scope. On systems with effective user IDs, **a foreign-owned entry protects the entire candidate containing it**. Scan roots containing `$HOME` (such as `/home`) disable default preselection; filesystem roots (`/`), `$HOME` itself, symlinked roots, and blank CLI paths are rejected.
- **Stable filesystem identities**: Directories reporting inode `0` are skipped as incomplete scans rather than deduplicated by missing identity, and any zero-inode entry inside a whole-directory candidate blocks deletion.
- **Frozen-plan revalidation**: After confirmation (or under `--yes`), deletion rechecks file/directory identities, ancestor links, current Git state, contents/metadata, Agent references, process occupancy, and installer locks against the planning snapshot:
  - **Changed candidates are skipped and newly discovered targets are never added.**
  - Deletion requires a non-empty frozen manifest that includes the candidate itself (including on the fallback filesystem path).
  - `--include-unverified` never allows a verified candidate to lose its project context after preview; an unverified candidate gaining project evidence or changing Composer/`.NET` verification likewise requires a fresh preview because pattern ownership may have changed.
  - Partial I/O failures report the failure and any `.hagency-cleanup-*` quarantine path. **Retained quarantines are protected from subsequent automatic cleanup and require manual inspection.**

## Rule schema and inheritance (`schema_version = 1`)

```toml
schema_version = 1

[[rules]]
id = "purge.artifacts"
exclude = ["**/build/keep.json", "**/dist/local/"]

[[rules]]
id = "clean.codex.versions"
keep_previous = 2
```

| Field | Type / Default | Rules and constraints |
| --- | --- | --- |
| `id` | `"clean.*"` or `"purge.*"` | Required; `clean.auto` and `purge.auto` are reserved. Matching an earlier `id` inherits omitted fields; an empty config leaves builtins active. |
| `match` | Expression `str` | Required on new rules; replaces the entire inherited expression on override. |
| `exclude` | `list[str]` (`[]`) | Ordered `GitIgnoreSpec` protection list (supports ordered `!` exceptions within `exclude`, while final exclusions across selected rules and their `ref` closure always win). |
| `enabled` | `bool` (`true`) | `false` disables selection everywhere, including through `ref`. |
| `auto_apply` | `bool` (`false` on new rules) | Controls top-level selection under default / `-r auto` runs (builtins declare their own defaults; ignored on `ref` targets). |
| `recursive` | `bool` (`false`) | Removes the 6-level depth cap for this rule's `project` / `cachedir-tag` scans. |
| `include_unverified` | `bool` (`false`) | Admits project candidates without verified project/Composer/`.NET` context for this rule. |
| `min_age_days` | `int` (`0`) | Minimum candidate age in days; strictest value across matching rules (including descendant matches) wins. |
| `preselect_after_days` | `int` (`7` for new generic/project rules) | Age threshold for default TUI checkbox preselection (`--yes` selects all eligible candidates regardless of preselection). |
| `keep_previous` | `int` (`1`) | Distinct fallback releases kept on `*.versions` Agent sources (largest active value wins; error on non-version rules unless `1`). |

Unsupported fields (`command`, `root`, `source`, `include`, `file_match`, top-level `min_file_size` / `max_file_size`, and former `all`/`any`/`not` condition tables) fail before scanning with no automatic migration. Replace numeric underscores in expressions (`10485761`, not `10_485_761`); syntax errors report the rule ID, config path, and decoded line/column.

### Project scan options

Apply independently to `--recursive` / `recursive` and `--include-unverified` / `include_unverified`:

| CLI option | Rule option | Effective behavior |
| --- | --- | --- |
| omitted | omitted / `false` | Depth 6; unverified project context or artifact purpose is excluded. |
| omitted | `true` | Enabled for this rule only. |
| present | either value | Enabled across all selected project rules for this run (no CLI flag overrides a configured `true` to `false`). |

Neither option relaxes Git, link, mount, or frozen-file protections or widens another rule's scope. Generic `paths` scans remain recursive, and Agent scan budgets remain independent. Project rules share traversal: below depth 6, traversal continues only within or toward recursive rules' anchored entries and `PATH` limits.

## Match expression DSL

Combine conditions with `!` (NOT), `&` (AND), `|` (OR), and parentheses (`! > & > |`, up to 64 expanded nesting levels; flat chains do not add nesting per operand). Spaces and newlines are allowed between tokens. String operands use single- or double-quoted TOML strings (operators inside quotes are literal). Boolean predicates allow shorthand (`is_image` == `is_image=true`, `!is_image` == `is_image=false`).

| Condition | Target type | Semantics |
| --- | --- | --- |
| `a & b` / `a \| b` / `(expr)` | Composite | Conjunction, disjunction, and grouping. |
| `!condition` / `!(expression)` | Negation | Negates within applicable file/directory types (`!(glob="pattern")` negates candidate selection; use `exclude` to preserve contents inside a selected directory). |
| `source = "..."` | Source-specific | `purge`: `"project"`, `"cachedir-tag"`. `clean`: `"codex.versions"`, `"claude.versions"`, `"copilot.versions"`, `"codex.staging"`. |
| `within = "./cache"` | Entry anchor | Matches descendants of a directory (resolved against the declaring TOML's directory; `~` expands to home). The entry directory itself is never selected. |
| `glob = "**/*.tmp"` | Path filter | `GitIgnoreSpec` pattern relative to the branch's base (discovered project root, or scan root when unverified, for `project`; `within` or invocation root for generic branches; installation/staging root for Agent branches). |
| `ref = "clean.media"` | Rule composition | Inlines a full rule ID with its exclusions and source/lock/process protections (`clean` may reference `clean` or `purge`; `purge` may reference only `purge`; cycles fail). |
| `file_size <= 1MB` | Regular files | Compares logical `st_size` (`<`, `<=`, `=`, `!=`, `>=`, `>`); combine with `&` for ranges. |
| `is_text`, `is_image`, `is_video` | Regular files | Case-insensitive final-extension classification; `!is_text` traverses directories and selects non-text regular files. |
| `is_empty_directory` | Directories | Matches real empty directories (`!is_empty_directory` matches non-empty directories), stopping on the first child entry. |

```toml
[[rules]]
id = "clean.media"
match = 'is_image | is_video'

[[rules]]
id = "clean.cached-media"
exclude = ["keep/**"]
min_age_days = 7
match = '''
  within=".local/cache" & glob="**/*" & ref="clean.media"
'''
```

Run `hgc file clean -r cached-media --dry-run`. Entry, exclusion, and candidate union rules:

- **Branch entries and CLI `PATH...`**: Each `|` branch resolves its own entry; rootless `ref` branches inherit their enclosing entry; ambiguous conjunctive entries fail before scanning. Referenced `project` sources require `PATH` or `within` and never use automatic home-root discovery. On `file clean`, relative CLI `PATH...` resolves from the invocation directory (`~` expands to home), intersects anchored `within` entries without changing `glob` bases (empty intersections produce no candidates), and supplies roots for rootless rules (unselected rootless rules are valid; selecting a rootless rule—including one with `auto_apply = true`—without `PATH` exits `2`).
- **Whole-directory exclusions and union**: All matching rules contribute to the candidate union (an independent path/source branch can still select a whole directory alongside a file-filter branch). Directories are atomic candidates: **one excluded descendant preserves the entire directory**, and neither another rule nor an overlapping scan root can bypass exclusions in the active rule/`ref` closure (rules outside that closure contribute no candidates or constraints). Duplicate and nested candidates coalesce; distinct hard-link paths remain removable while allocated space is counted once.

## File size and media-name filters

```toml
[[rules]]
id = "clean.large_non_text"
match = 'file_size >= 100MiB & file_size <= 2GiB & !is_text'
```

- **Size syntax**: Accepts non-negative byte integers (`1024`) or decimal/binary units (`B`, `KB/MB/GB/TB` = 1000, `KiB/MiB/GiB/TiB` = 1024, case-insensitive). Spaces or tabs may separate number and unit (`1 MB` == `1MB`); quoted literals require a unit (`"1024B"` or `"1.5MiB"`, never `"1024"`). Decimals must resolve to whole bytes; booleans, bare floats, negative values, unknown units, and values above `2^63 - 1` fail. Contradictory comparisons (`file_size >= 2 & file_size <= 1`) match nothing. Filters check logical `st_size` (including sparse holes), whereas previews report estimated allocated disk space.
- **Extension classification**: Centralized in [`file_filters.py`](../../src/hagency_cli/files/cleanup/file_filters.py) using case-insensitive final extensions — **never reading file bytes or system MIME databases** (custom classification lists are not supported):
  - **Text**: standard document, log, data, config, source, and script extensions, plus `README`, `LICENSE`, `Dockerfile`, `.gitignore`, `.env`, `.env.*`, and **only** `Cargo.lock`, `poetry.lock`, and `uv.lock` among `.lock` files.
  - **Image**: `.jpg .jpeg .jfif .png .apng .gif .webp .bmp .tif .tiff .ico .avif .heic .heif .jxl .svg`.
  - **Video**: `.mp4 .m4v .mkv .mov .avi .webm .mpg .mpeg .wmv .flv .3gp .3g2 .mts .m2ts .vob .ogv`.
  - **Edge cases**: `.svg` is both text and image; `.ts` is text, not video. Unknown names match no positive class; binary bytes named `file.txt` count as text; `file.log.1` does not match `.log`. Because `yarn.lock`, `Gemfile.lock`, `composer.lock`, and `Dockerfile.dev` are outside the fixed text list, `!is_text` can select them — add `exclude` patterns for files you want to retain.

## Empty-directory cascades and `clean.project_default`

A generic path branch with a positive `is_empty_directory` predicate (such as `ref="clean.empty_directories"`; `!ref=...` disables, `!!ref=...` enables) activates **post-deletion ancestor cascading** on `file clean`:

- `file purge` never cascades, and `project`, `cachedir-tag`, or Agent source branches do not enable cascades on their own (add `| ref="clean.empty_directories"` to opt in from a project-based `clean` rule).
- After deleting selected candidates, `clean` walks only their ancestor chains bottom-up (deepest directories first across sibling branches) and removes directories that became empty, without extra confirmation (included in `--yes`) and without rescanning unrelated directories or deleting unselected pre-existing empty directories.
- Previews display a cascade notice, while listed paths and byte totals reflect scan-time candidates only (ancestor removals are determined after deletion). Each cascaded ancestor undergoes fresh config, identity, Git, link, and mount verification; any failure is reported while completed removals stay completed.

Repository policy [`clean.project_default`](../../../../hagency-cleanup.toml) (`auto_apply = false`):

1. Runs `purge.artifacts` and `purge.cachedirs` (`recursive = true`, `include_unverified = true`) across each supplied project `PATH` (including `.local/`).
2. Selects untracked lowercase `*.log` regular files anywhere beneath `PATH`, and filters remaining files under `<PATH>/.local/` to retain text/images `<= 1MB` (1,000,000 bytes) and videos `<= 50MB` while selecting everything else.
3. References `clean.empty_directories` (`--yes` selects all pre-existing empty directories; interactive TUI runs can leave them unchecked). Whole purge candidates execute before remaining `.local` file candidates (pruning nested file scans unless a purge directory was rejected by exclusions or age).
4. Has no `within` anchor (`/.local/**` is relative to each supplied `PATH`): always pass the project root (for example `./`, not `./.local`); omitting `PATH` exits `2`.

## Scan budgets, `--yes`, and inspecting rules

### Scan timeout and progress (`--scan-timeout`)

```sh
hgc file clean -r project_default ./ --dry-run
hgc file clean -r project_default ./ --scan-timeout 600 --dry-run
```

- `--scan-timeout SECONDS` (`0` = unlimited, default) sets one shared cooperative budget across all generic/project paths and candidate checks in the invocation. It does not alter the 60-second per-Agent budgets or deletion revalidation budgets, and cannot be combined with `purge --paths` (even as `0`).
- **Cooperative limit**: The budget **cannot interrupt a blocking OS filesystem call**, finalizing already inspected entries can take extra time after expiry, and **a partial preview is not a complete inventory**. Unfinished candidates are omitted; fully verified candidates remain selectable (or deletable with `--yes`), while **exit status remains `1`** even if selected deletions succeed or the user cancels.
- TTY runs render throttled stderr progress (up to 5 updates/s without an estimated percentage); `Ctrl+C` exits `130` and never enters deletion. Python `CleanupUI` implementations may define `scan_progress(ScanProgress)` to receive throttled and final diagnostic events (planning caches Git tracked-path indexes and ancestor scopes during scanning only; deletion rechecks live Git and filesystem state independently).

### Unattended deletion (`--yes` / `-y`)

```sh
hgc file clean -r project_default ./ --yes
hgc file clean -r project_default ./ --yes --dry-run
hgc file purge ./project -r artifacts -y
```

`--yes` selects every eligible candidate (including recent items below `preselect_after_days`) and skips interactive prompts in both TTY and non-TTY runs (`--yes --dry-run` previews all eligible candidates without prompts or writes; `purge --paths` cannot be combined with `--yes`). **Exclusions, `min_age_days`, retained Agent versions, foreign-owner/Git/link/mount protections, and deletion-time configuration and frozen-file checks still apply.** Python callers pass `CleanRequest(yes=True)` or `PurgeRequest(yes=True)` (invalid selections raise `CleanupSelectionError`; config and runtime failures are reported in `CleanupReport`, with exit codes `0` = ok/cancelled, `1` = config/timeout/partial failure, `2` = CLI usage error, `130` = interrupted).

### Inspecting rules and selecting rules

```sh
hgc file rule
hgc file rule --command clean
hgc file rule clean.project_default
hgc file rule --config ./hagency-cleanup.toml
hgc file clean -r custom-cache --dry-run
hgc file clean ./target -r custom-cache --dry-run
hgc file clean -r auto -r custom-cache --dry-run
hgc file purge ./project -r temp-files -r artifacts -R --dry-run
```

- **`file rule [RULE_ID]`**: Lists merged rules (including disabled ones) in load order with full ID, state (`auto`, `explicit-only`, `disabled`), source, and origin (without inspecting cleanup targets or printing the removed `command` field). Passing an exact **full `RULE_ID`** (no shorthand) prints effective fields and a canonical copyable `match` expression.
- **`-r` / `--rule`**: Defaults to `auto` (`auto_apply = true`). Repeat `-r` to select specific rules (only the initial `clean.` / `purge.` prefix may be omitted — `clean.codex.staging` -> `codex.staging`, never `staging`; case-sensitive without whitespace trimming) and include `-r auto` to keep automatic rules. Rules execute in config load order; unknown, disabled, or cross-command IDs fail before scanning without falling back to `auto`. An empty selection prints `no_rules_selected` and exits `0` (even on platforms where non-empty `clean` rules are unsupported).
- **Preview hygiene**: Previews display exact paths, file/directory type, grouping, allocated size, matched rule IDs, config sources, and protection reasons. Control and bidirectional formatting characters are rejected in candidate paths, rule IDs, and custom roots, and escaped in error output.

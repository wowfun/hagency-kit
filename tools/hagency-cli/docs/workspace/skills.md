# Skills

[CLI guide](../../README.md) | [Configuration](../configuration.md) | [Sources](sources.md) | [Configuration commands](config.md)

`hgc skill` discovers `SKILL.md` directories across workspace and external sources and installs them into target `.agents/skills` containers.

## Checking skills (`skill check`)

`hgc skill check [NAMES]...` inspects `./.agents/skills`. Choose `-d DIR` for `DIR/.agents/skills`, `-p PATH` for an exact container, `-g` for `~/.agents/skills`, or `-P NAME` to validate the profile's selections instead. `-S SOURCE` filters by registered source and can be repeated.

An installed-directory scan checks skill links (including dangling links) and directories with `SKILL.md`. Unrelated files and unmarked independent directories are ignored. Naming an entry explicitly checks it even if its marker is missing.

An explicitly requested name with no installation matching the selected scope is `not-found`. Profile selector problems are `selection-error`.

`Updated` is the last Git commit touching the skill directory, or the newest local file modification for a local or copied skill. Offline inspection never downloads missing Git objects. `Synced` uses a nonempty `FETCH_HEAD` or a recorded clone time, otherwise `-`; checkout and pack maintenance times are not sync times. A shallow history boundary is displayed as `shallow` instead of a date. It only generates a warning if the configuration requests full history.

`ok` and `copied` are healthy. `broken`, `invalid` (missing `SKILL.md`), `removed`, `moved`, `source-missing`, and profile selection conflicts are errors. A same-name match is only a possible replacement. `moved` and a reinstall hint require Git history showing an exact rename of the marker to that candidate in the same source. `deprecated`, unexpectedly shallow history, and dates older than `--stale-days N` (`stale`) are warnings. `--remote` also compares the configured branch or tag with the checkout: `behind`, `ahead`, and `diverged` are warnings; `remote-missing` and `remote-error` are errors. Errors exit `1`; `--strict` also exits `1` for warnings.

With `skill check --remote`, the `Remote` column shows the source comparison and each source diagnostic is printed once. An advertised tip not present locally may need a temporary commit-only fetch to distinguish an update from a rewrite. This does not update the source's refs, shallow boundary or fetch timestamp.

## Discovering skills (`skill list` / `ls`)

`skill list` prints locally available skills as exact `SOURCE:selector` lines ready to pass to `skill add` (`.` denotes a skill at the source root):

```text
$ hgc skill ls --source hagency-kit
hagency-kit:skills/analyze-diff
hagency-kit:skills/diagnose-ai-workflow
hagency-kit:skills/log-analyzer
```

```sh
hgc skill list --source owner/repo --root ./kit
hgc skill list --profile dev
hgc skill list --source owner/repo --profile dev
```

- **Filtering**: Repeat `--source, -S` (registered source names) to restrict sources; combine with `--profile, -P` to list their intersection. Empty matches print nothing to stdout; missing-checkout warnings go to stderr.
- **Archive exclusion**: Discovery, bare-name lookup, subtree selectors, `--all`, interactive pickers, and shell completion skip directory segments named `archive`, `archived`, or `deprecated` (case-insensitive; names like `archive-tools` remain active). Selecting an archived skill requires its exact directory reference (for example, `hagency-kit:skills/deprecated/git-collab-flow`), which emits a warning; pointing at an archive parent never selects its children.
- `skill list` inspects discoverable source content, not installed target directories.

## Installing skills (`skill add` / `a` / `install` / `i`)

Installs either a single skill/source input or all skills declared by `--profile, -P NAME` (specify exactly one of the two) into `./.agents/skills`, unless overridden by [destination flags](../configuration.md#skill-installation-destinations) (`--dir/-d`, `--path/-p`, `--global/-g`).

```sh
hgc skill add hagency-kit:skills/analyze-diff
hgc skill add hagency-kit:skills/analyze-diff --copy
hgc skill add owner/repo --skill code-review --skill tools/testing -d ./project
hgc skill add https://github.com/owner/repo.git --ref main --all
hgc skill add https://github.com/cursor/plugins/tree/main/pstack/skills/reframe
hgc skill add ./local-skills --all --dry-run
hgc skill add -P dev -d ./project
hgc skill add -P dev -g
```

### Profile installation (`--profile` / `-P`)

- Installs all effective `[skill.*]` selections declared by the named profile, using the same validation, conflict resolution, and link/copy modes as [`config apply`](config.md#materialization-and-tool-installation) (without installing tools).
- Mutually exclusive with a positional skill argument and with `--skill`, `--all`, `--source-name`, and `--ref`.
- Never writes configuration files or fetches remote repositories: unknown profiles fail, and every selected source checkout must already exist locally (run `hgc source sync -P NAME` first).
- `--global, -g` sets only the installation destination to `~/.agents/skills` and can be combined with `--root` or `--config` (unlike `config apply -g`, which restricts configuration discovery to the global node).

### Accepted input forms and source reuse

| Input | Resolution and registration behavior |
| --- | --- |
| Exact `SOURCE:selector` or unique skill name | Resolves against registered sources (takes precedence over GitHub `owner/repo` shorthand). Cannot be combined with `--skill` or `--all`. |
| Registered source name | Selects from that source without modifying `config.toml`. |
| Git repository URL or GitHub `owner/repo` | Registers or reuses the [repository ID and checkout](../configuration.md#defaults-and-sourcename). An existing ID must match the URL and any explicit `--ref`; the command never registers a second alias or switches the checkout. GitHub URL matching ignores a trailing `/` and `.git` within the same transport. |
| GitHub skill directory URL | Installs the directory containing `SKILL.md` at the selected branch or tag. The URL supplies both ref and selector; omit `--ref`, `--skill`, and `--all`. |
| Explicit local path (`./`, `../`, `~`, absolute, Windows drive) | Resolves from the invocation directory; reuses the most specific containing registered source scoped to that subtree (a local subdirectory inside an existing remote checkout also accepts `--ref` when it matches that checkout), or registers a new local source named after the directory unless tied matches require `--source-name`. |

Acquisition rules for URL/path inputs:

- New source names cannot contain path traversal or selector delimiters.
- `--source-name` may confirm the source selected by a repository ID, `SOURCE:selector`, or unique skill name. A mismatch is an error.
- Existing source checkouts and URL/ref settings are never switched automatically. If the local checkout is off its configured ref, run `hgc source sync OWNER/REPO`. If the input requests a different ref from the registration, use `OWNER/REPO:selector` without `--ref` to select from the registered checkout. An occupied unregistered checkout path aborts before registration.
- `--checkout-dir` sets the saved checkout path when registering a new remote source, and overrides checkout lookup for the current run on existing sources.
- Execution proceeds in order: validate, register, fetch a missing checkout, select skills, then install. For a qualified branch or tag, the first fetch happens in a temporary repository; no checkout is published if that fetch fails. A failed fetch with no checkout restores this command's new registration unless another writer changed the registry. Pre-existing registrations, partial checkouts at the destination, and repositories already fetched before a later failure are retained.
- `--dry-run` does not register, fetch, or install skills. It can inspect a local Git checkout; missing checkouts are marked unverified. [First-run global initialization](../configuration.md#configuration-nodes) still applies.

### Selector filtering

- A source containing a single active skill installs directly.
- For multi-skill sources, pass repeatable `--skill` / `-s` (source-relative skill or subtree paths; absolute paths, `..`, and escaping symlinks are rejected) or `--all` (mutually exclusive). Without either flag, TTY runs open an unselected multi-select picker (cancelling or submitting an empty selection installs nothing) and non-TTY runs fail before writing.

## Duplicate-name resolution

When multiple selected skills share the same final skill name, all conflicts are resolved before the first installation write (including under `--all`):

1. **Intra-source non-plugin preference**: Within a single source (after selector filtering), candidates whose source-relative path contains no `plugin`-like segment (`plugin`, `plugins`, `chatgpt-plugins`, etc., case-insensitive; the source root directory's own name is ignored) win automatically over `plugin` copies, without prompting in TTY, non-TTY, or `--dry-run` runs. This preference does not alter `skill list` discovery or save a persistent choice.
2. **Explicit preservation**: Exact path selectors and entries explicitly chosen in the interactive multi-select bypass automatic suppression; if an explicit `plugin` copy collides with another selected copy, both enter conflict resolution. Subtrees containing only `plugin` copies remain selectable.
3. **Interactive vs non-interactive tie-breaking**: Remaining ties (multiple ordinary copies, all-plugin copies, or cross-source duplicates) prompt in a TTY, list conflicts without prompting in `--dry-run`, and fail before writes in non-TTY runs.

## Materialization modes

- `skill add` defaults to symbolic links on Linux, macOS, and WSL, and directory junctions on native Windows. Pass `--copy, -cp` or `--link-mode` (`symlink`, `junction`, `copy`) to override the method (`--copy` cannot be combined with `--link-mode`; see [Configuration commands](config.md#materialization-and-tool-installation)).
- Independent (non-link) directories at the destination are never overwritten (and `--copy` refuses to overwrite any existing destination entry). Existing links of the selected type may be retargeted, and unselected skills in the destination remain untouched. Installation has no tracking or pruning, is not transactional, and does not roll back earlier entries if a later write fails.

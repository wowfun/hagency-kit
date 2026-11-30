# Sources

[CLI guide](../../README.md) | [Configuration](../configuration.md) | [Skills](skills.md) | [Profiles](profiles.md)

`hgc source` (alias `s`) registers local directories and Git repositories in `hagency-config.toml`, inspects checkout health, and synchronizes remote checkouts.

```sh
hgc source add local-skills --path ./skills --dry-run
hgc source add https://github.com/owner/repo.git --ref main --sync
hgc source list
hgc source show repo
hgc source sync --profile dev --depth 1 --dry-run
hgc source sync --profile dev --depth 1
hgc source sync --profile dev --slice 1,3:
hgc source remove local-skills
```

## Registering sources (`source add` / `a`)

Requires an existing Hagency workspace.

| Input form | Behavior |
| --- | --- |
| `NAME --path PATH` | Registers a local directory source (`PATH` resolves relative to the workspace root). |
| `NAME --url URL` | Registers a remote Git source under `NAME`. |
| `GIT_URL` | Infers the source name from the repository basename; if occupied, retries `owner/repo` unless overridden with `--name`. |

- `--ref` and `--remote-name` require a remote URL.
- `--sync` writes `hagency-config.toml` first and then runs synchronization; if checkout fails, the registration remains saved.
- `--dry-run` previews both the TOML entry and planned Git operations without fetching or writing.

## Inspecting sources (`source list` / `ls`, `source show`)

- **`source list`** prints a tab-separated table (`name`, `type`, `path`, `url`, `ref`) for valid entries and emits stderr warnings for malformed individual entries while still listing healthy ones.
- **`source show NAME`** resolves only `NAME` and exits with status `1` if `NAME` is unknown or malformed. Invalid TOML syntax or invalid `[defaults]` stops both commands.

### Health diagnostics

Both commands inspect local paths on stderr without fetching:

- Inspection stops as soon as it finds one active `SKILL.md` directory; proving a source is empty or archived-only walks the full checkout.
- Diagnostics distinguish missing remote checkouts (with a suggested `hgc source sync` command), missing local paths, non-directories, empty sources, and deprecated sources.
- A source is reported as deprecated when its path contains an archive segment (`archive`, `archived`, `deprecated`) or every discovered skill inside it is archived. Mixed checkouts containing at least one active skill are healthy.

## Synchronizing checkouts (`source sync`)

- **Selection**: With no positional names or `--profile`, `sync` selects all registered sources. Passing both positional names and `--profile NAME` syncs their union. Local sources are checked in place without network calls.
- **Slicing (`--slice` / `-s`)**: Filters the selected list by 1-based inclusive indexes or ranges (for example, `1,3:5`, `:3`, `4:`).
- **Batch resilience**: Transient Git network errors retry automatically with a 5-minute timeout per Git command. If a source fails, `sync` continues remaining sources and exits `1` at the end; retry failed names or slices directly (no resume cursor is persisted).

### Diverged branches and `--reanchor`

Normal sync verifies that the configured path is the root of the Git checkout before changing it. Branches fast-forward and diverged histories are refused. Tags stay detached and updates to an existing tag are refused. Use `refs/tags/NAME` when a branch and tag share a name. Config edits preserve unrelated TOML and report a retryable conflict if another writer changes the file. When upstream rewrites history on a clean, disposable checkout, `--reanchor` resets the branch to fetched upstream history without creating backup refs:

```sh
hgc source sync repo --reanchor --dry-run
hgc source sync repo --reanchor
```

`--reanchor` requires a clean working tree (no staged, unstaged, or untracked files). Because `--dry-run` does not fetch, it describes reanchoring conditionally.

## Removing sources (`source remove` / `rm`)

`source remove NAME` deletes only the `[source.NAME]` table in `hagency-config.toml`, preserving local checkouts and already installed skills. If any saved profile references `NAME`, removal fails unless `--force` is passed; `--force` leaves profile files untouched so they can be updated separately.

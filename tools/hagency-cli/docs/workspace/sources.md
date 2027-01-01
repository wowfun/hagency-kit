# Sources

[CLI guide](../../README.md) | [Configuration](../configuration.md) | [Skills](skills.md) | [Configuration commands](config.md)

`hgc source` (alias `s`) registers local directories and Git repositories in `config.toml`, inspects checkout health, and synchronizes remote checkouts.

When referring to a registered source on the command line, the exact ID wins. A bare repository name also selects `owner/repo` if exactly one registered ID ends in `/repo`. For example, `hgc s sync archify` and `hgc skill add archify:skills/demo` can refer to `tt-a1i/archify`. If several owners match, the command lists the full IDs and requires an explicit choice. Registrations, saved profile keys, and reported selectors retain their full IDs.

```sh
hgc source add local-skills --path ./skills --dry-run
hgc source add https://github.com/owner/repo.git --ref main --sync
hgc source list
hgc source show owner/repo
hgc source sync --profile dev --depth 1 --dry-run
hgc source sync --profile dev --depth 1
hgc source sync --profile dev --slice 1,3:
hgc source remove local-skills
```

## Registering sources (`source add` / `a`)

The [write target](../configuration.md#write-targets) determines which node is edited.

| Input form | Behavior |
| --- | --- |
| `NAME --path PATH` | Registers a local directory source (`PATH` resolves relative to the declaring node’s path anchor). |
| `OWNER/REPO --url URL` | Registers the repository under its [repository ID](../configuration.md#defaults-and-sourcename). |
| `GIT_URL` | Infers `owner/repo`. Supply `--name ID` to choose a different ID. An occupied ID is an error. |

- For a first Git source, set `defaults.checkout_dir` or pass `--checkout-dir DIR` to store the checkout path for this source. `--ref` and `--remote-name` require a remote URL.
- Unrelated invalid source entries do not prevent registration. The proposed entry, global defaults, and checkout collisions with valid sources are still checked.
- An existing checkout can be registered in place if it is the Git root and its configured fetch URL matches. `--sync` can add a missing named remote; it never replaces a conflicting fetch URL.
- `--sync` follows the [source acquisition rules](skills.md#accepted-input-forms-and-source-reuse): a failed first fetch with no checkout rolls back this command's registration; partial checkouts and intervening registry edits are preserved.
- `--dry-run` previews both the TOML entry and planned Git operations without fetching or writing.

## Inspecting sources (`source list` / `ls`, `source show`)

- **`source list`** prints a tab-separated table (`name`, `type`, `path`, `url`, `ref`) for valid entries and emits stderr warnings for malformed individual entries while still listing healthy ones.
- **`source show NAME`** resolves only `NAME` and exits with status `1` if `NAME` is unknown or malformed. Invalid TOML syntax or invalid `[defaults]` stops both commands.
- Source inspection, registration previews and Git diagnostics omit URL credentials. `config show` prints the effective configuration itself.

### Health diagnostics

Both commands inspect local paths on stderr without fetching:

- Inspection stops as soon as it finds one active `SKILL.md` directory; proving a source is empty or archived-only walks the full checkout.
- Diagnostics distinguish missing remote checkouts (with a suggested `hgc source sync` command), missing local paths, non-directories, empty sources, and deprecated sources.
- A source is reported as deprecated when its path contains an archive segment (`archive`, `archived`, `deprecated`) or every discovered skill inside it is archived. Mixed checkouts containing at least one active skill are healthy.

## Synchronizing checkouts (`source sync`)

- **History**: Without `--depth` or `defaults.depth`, a new checkout requests `--filter=blob:none`: commits and trees are available locally, while file contents are downloaded as needed (servers without filter support may send full objects). Sync reports when it is about to download full history for an existing shallow checkout (`--filter=blob:none --unshallow`); `--dry-run` previews the promotion without downloading. An existing full-history checkout keeps its transfer policy: full clones stay full, and partial clones keep their configured filter. Set an explicit depth to retain shallow history. Source acquisition by `source add --sync` and `skill add` uses the same rules.
- **Selection**: With no positional names or `--profile`, `sync` selects all registered sources. Passing both positional names and `--profile NAME` syncs their union. Local sources are checked in place without network calls.
- **Slicing (`--slice` / `-s`)**: Filters the selected list by 1-based inclusive indexes or ranges (for example, `1,3:5`, `:3`, `4:`).
- **Batch resilience**: Transient Git network errors retry automatically with a 5-minute timeout per Git command. If a source fails, `sync` continues remaining sources and exits `1` at the end; retry failed names or slices directly (no resume cursor is persisted).
- **Shallow checkout locks**: If Git reports that its `shallow.lock` already exists, the fetch fails once and reports the lock path. Wait for any Git operation using that repository (including linked worktrees) to finish. Only if it was interrupted and the lock remains, rename that lock and rerun sync. Hagency never removes or renames Git locks.
- **Interrupted transfers**: Foreground Git and SSH commands can prompt on the controlling terminal on POSIX; on Windows, transfers run in a headless private console without opening a console window (interactive authentication uses GUI credential helpers such as Git Credential Manager or `GIT_ASKPASS` / `SSH_ASKPASS`, or preloaded SSH keys). On timeout or Ctrl+C, Hagency first asks its fetch or clone to stop so Git can release its locks, then forcibly stops any remaining helpers after a short grace period. A timeout fails that source; Ctrl+C stops the batch. A forced stop can leave a Git lock.

### Diverged branches and `--reanchor`

Normal sync verifies that the configured path is the root of the Git checkout before changing it. Branches fast-forward and diverged histories are refused. Tags stay detached and updates to an existing tag are refused. Use `refs/tags/NAME` when a branch and tag share a name. Config edits preserve unrelated TOML and report a retryable conflict if another writer changes the file. When upstream rewrites history on a clean, disposable checkout, `--reanchor` resets the branch to fetched upstream history without creating backup refs:

```sh
hgc source sync owner/repo --reanchor --dry-run
hgc source sync owner/repo --reanchor
```

`--reanchor` requires a clean working tree (no staged, unstaged, or untracked files). Because `--dry-run` does not fetch, it describes reanchoring conditionally.

## Removing sources (`source remove` / `rm`)

`source remove NAME` deletes only the `[source.NAME]` table in `config.toml`, even if that entry or another entry is invalid. Local checkouts and installed skills are preserved. If any saved profile references `NAME`, removal fails unless `--force` is passed; `--force` leaves profile files untouched so they can be updated separately.

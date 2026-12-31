# Tools

[CLI guide](../../README.md) | [Configuration](../configuration.md) | [Configuration commands](config.md)

`hgc tool` declares CLI tools in `config.toml` and `profiles/<name>/config.toml`, probes `PATH` availability and versions, and manages installations across language package managers, system package managers, portable archives, and plugin-registered installer backends.

```sh
hgc tool ls
hgc tool check --profile dev --strict
hgc tool a playwright -i pnpm -i npm --post-install-arg install-deps --post-install-arg chromium
hgc tool a yt-dlp -i uv --package "yt-dlp[default]" --depends-on ffmpeg
hgc tool a ffmpeg --profile dev --version ">=7,<10"
hgc tool rm ffmpeg --profile dev
hgc tool i playwright --install-dir ./tools
hgc tool i playwright --post-install
hgc tool i yt-dlp
hgc tool i yt-dlp --no-deps
hgc tool i gh
hgc tool i rg
hgc tool i markitdown --install-dir ./tools -- --offline
hgc tool update markitdown -- --offline
hgc tool update yt-dlp --with-deps
hgc tool uninstall playwright --install-dir ./tools
hgc config i -P dev -T --dry-run
```

## Catalog schema and profile inheritance

```toml
[tool.playwright]
install = ["pnpm", "npm"]
post_install_args = ["install-deps", "chromium"]

[tool.ffmpeg]

[tool.gh]

[tool.rg]
package = "ripgrep"

[tool.markitdown]
install = ["uv"]
package = "markitdown[pdf,docx,pptx]"

[tool.yt-dlp]
install = ["uv"]
package = "yt-dlp[default]"
depends_on = ["ffmpeg"]
```

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Set `false` in a profile to exclude an inherited workspace tool. |
| `command` | `<name>` | Executable name probed on `PATH` and verified after installation. |
| `package` | `<name>` | Package identifier (supports `pkg[extra1,extra2]` for `uv`). |
| `version` | `"*"` | Exact version, PEP 440 range (for example, `">=1.50,<2"`), or `"*"` (omitting accepts any version). |
| `install` | Platform native manager(s) | Ordered installer preference list (`pnpm`, `npm`, `uv`, `winget`, `brew`, `apt`, `dnf`, `pacman`, plus any non-portable `ToolInstallerBackend` registered in `ToolInstallerRegistry`). |
| `version_args` | `["--version"]` (`["-version"]` for `ffmpeg`) | Arguments passed when probing the executable's version. |
| `install_args` | `[]` | Saved argv tokens passed to the selected package manager whenever `install` or `upgrade` runs the manager (does not prevent `install` from reusing a compatible installation). |
| `post_install_args` | `[]` | Optional arguments passed to the verified installed executable when `--post-install` is passed to `tool install` or `tool upgrade`. |
| `depends_on` | `[]` | Ordered list of declared tool names (or a single string) required by this tool. Undeclared names, self-dependencies, and cycles are errors; dependencies masked with `enabled = false` in a higher layer are omitted from the effective dependency list. |

Tools inherit declarations from lower-priority nodes. Matching tables in `profiles/<name>/config.toml` override individual fields (array fields replace the inherited array).

- **`tool add` (`a`)**: Creates or updates supplied fields (`--install, --method, -i`, `--version-arg`, `--install-arg`, `--post-install-arg`, and `--depends-on` are repeatable; supports `--dry-run`).
- **`tool remove` (`rm`)**: Deletes a declaration from `config.toml` or a profile-only table (refusing if an enabled tool in the node or its profiles would be left with an undeclared dependency), or writes `enabled = false` when masking an inherited tool in the writable node (supports `--dry-run`).

## Listing tools (`tool list` / `ls`)

`tool list [NAME] [-P PROFILE]` displays the effective command, version requirement, installers, package, active `depends_on` entries (when present), and recorded installation locations. It reads receipts without creating a database, starting subprocesses, or querying package registries.

## Checking tools (`tool check`)

`tool check [NAMES]... [-P PROFILE]` runs version probes (up to 60 seconds each) and verifies receipts for the selected declarations. When `NAMES` are given, transitive active `depends_on` tools are expanded in topological order before their dependents unless `--no-deps` is passed. Receipts are shared by all workspaces and profiles: the absence of a declaration here does not establish that a receipt is orphaned. A malformed receipt is reported for its tool without preventing checks on other installations.

`--install-dir DIR` restricts inspection to that root. System-only native installers and native executables on PATH outside the root are `outside-install-dir` when no installation is found there. Omit the option to check system availability. Missing tools for a relocatable installer are still errors in the requested root.

`ok` means the executable satisfies its version requirement (`*` accepts a working command without a known version). `missing`, `unavailable`, `version-mismatch`, `version-unknown`, `invalid-receipt`, `receipt-missing`, `checksum-mismatch`, `ownership-lost`, `config-drift`, and `extras-missing` are errors. `shadowed` and `not-on-path` identify recorded installations the current shell won't select. `Modified` is the binary's modification date. `--stale-days N` flags older files; `--remote` queries installer metadata for the latest compatible release and marks newer releases `outdated`. PATH, age and outdated-release warnings exit `0` unless `--strict` is given. Errors exit `1`.

With `--remote`, `upstream-unknown` is a warning when no available installer provides version metadata or no compatible release is reported. A failed metadata query is `remote-error`; local availability and version findings are preserved in either case. For uv, the check resolves the highest stable version satisfying the declaration using its configured indexes and interpreter. It does not install packages, run source builds or download Python interpreters.

## Installing, upgrading, and uninstalling

### Manager selection and package notes

`tool install` (`i`) ensures active transitive `depends_on` tools are installed first in topological order (pass `--no-deps` to install only the named tool), reusing a compatible active or recorded installation when no passthrough arguments are given after `--` (even when `install_args` are configured), or installing the latest compatible stable release. `tool upgrade` (`update`, `u`) upgrades only the named tool by default (pass `--with-deps` to upgrade active transitive dependencies first in topological order) within the configured range, and `tool uninstall` removes only the named tool's installed software while keeping its catalog declaration (`--dry-run` previews all three). Passthrough manager arguments after `--` and `--post-install` apply only to the explicitly requested target tool, and installer output streams live as it runs. Configured `post_install_args` are opt-in and never run implicitly during default installs, upgrades, or `config apply --with-tools`; pass `--post-install` to `tool install` or `tool upgrade` to run them (including when reusing an existing compatible installation). `--post-install` fails before modifying dependencies if the requested tool declares no `post_install_args`, and `--dry-run` previews the post-install command. A hook launched from a terminal can prompt there. Hook failure leaves the verified installation recorded and available for retry: `hgc tool` commands report a scoped `hgc tool install ... --post-install` command preserving the originating `--profile`, `--root`, `--config`, `--global`, and `--install-dir` selectors alongside the direct verified executable command, whereas `config apply --with-tools` prints only the direct verified executable and `post_install_args` so it never points at an ambient catalog. The kit’s Playwright hook (`playwright install-deps chromium`) runs `sudo apt-get` on Debian/Ubuntu Linux (requiring an interactive terminal or passwordless `sudo`; non-Debian Linux distributions install host browser libraries via their native package manager, while macOS and Windows need none). Run `playwright install chromium` to download the browser binary.

Hagency selects the first available manager from `ToolInstallerRegistry` in declared `install` order (`apt` checks `apt-get`):

| Manager | Installation behavior |
| --- | --- |
| `pnpm`, `npm` | Install a global Node.js command (supports isolated `--install-dir`). Package-specific setup commands (such as browser binaries or system dependency scripts) are not run implicitly; invoke them via `--post-install` when declared in `config.toml`, or run the tool's own setup command directly. |
| `uv` | Install an isolated Python tool environment with declared extras (supports `--install-dir`). `markitdown[pdf,docx,pptx]` ensures configured PDF, Word, and PowerPoint extras even when a base `uv` installation already exists. |
| `winget` | Select the exact Windows package ID. Hagency maps `ffmpeg` to `Gyan.FFmpeg`, `gh` to `GitHub.cli`, and `ripgrep` to `BurntSushi.ripgrep.MSVC`. Supports `--install-dir` and uses `--scope user` when managing installations under a root. |
| `brew` | Select the matching macOS Homebrew formula. |
| `apt`, `dnf`, `pacman` | Install the distribution package (`pacman` maps `gh` to `github-cli`; interactive terminals can authenticate with `sudo`; unattended runs need existing credentials or passwordless `sudo`). |
| Portable FFmpeg | For a new `ffmpeg` installation whose version or `--install-dir` destination the native manager cannot satisfy (or when no declared manager is installed), download, SHA-256-verify, and extract a Gyan Windows x64 build or Martin Riedl Linux/macOS (`amd64` / `arm64`) archive. Upgrades retain the recorded installation and manager. |

If the selected manager fails during execution, the error is reported directly without retrying later managers. `upgrade` and `uninstall` can also act on external installations when the manager identifies ownership of the package and matching executable.

### Locations, Git Bash `PATH`, receipts, and locks

- **Default roots and `--install-dir`**: Native Windows defaults new installations to `D:\hagency\<username>\tools` (falling back to `$XDG_DATA_HOME/hagency/tools` or `~/.local/share/hagency/tools`) and adds the executable directory to the user `PATH` for new terminals. Other platforms use each manager's global paths. An explicit `--install-dir` selects a separate installation even when another version is on `PATH`; system package managers that cannot relocate a generic package report the unsupported destination.
- **`PATH` reporting and Git Bash**: When the current shell resolves a different executable or none, `install` prints both `Installed:` and `PATH:` lines (including when reusing an existing copy). In an already open Git Bash session on Windows, prepend the reported directory to use it immediately:

```bash
export PATH="/d/hagency/$USERNAME/tools/bin:$PATH"
hgc tool check markitdown
```

- **Receipts and `--forget`**: Verified installations are recorded in `$XDG_STATE_HOME/hagency/tools/installs.sqlite3` (use `--install-dir` to choose among multiple recorded copies; on Windows, `uninstall` removes a Hagency-published user `PATH` entry once no commands or recorded tools remain in that directory). If an installation was replaced manually or ownership can no longer be verified, run `hgc tool uninstall NAME --forget` (with `--install-dir` when needed, or `--dry-run` to preview) to discard the local receipt while keeping files and `PATH` entries in place — this also works after removing the catalog declaration.
- **Concurrency locks**: Separate tools can install concurrently; a concurrent operation on the same tool name, package, or command reports the lock conflict immediately and can be retried after the first operation finishes. Opt-in `post_install_args` hooks resolve symlinked entrypoints to their verified target and spawn the hook process after the receipt is recorded while still holding the tool lock, then release the lock while waiting for the hook process to complete.

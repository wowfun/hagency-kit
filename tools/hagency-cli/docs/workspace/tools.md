# Tools

[CLI guide](../../README.md) | [Configuration](../configuration.md) | [Profiles](profiles.md)

`hgc tool` declares CLI tools in `hagency-config.toml` and `profiles/<name>/config.toml`, probes `PATH` availability and versions, and manages installations across language package managers, system package managers, portable archives, and plugin-registered installer backends.

```sh
hgc tool ls
hgc tool ls --no-probe
hgc tool ls --profile dev --strict
hgc tool a playwright -i pnpm -i npm
hgc tool a ffmpeg --profile dev --version ">=7,<10"
hgc tool rm ffmpeg --profile dev
hgc tool i playwright --install-dir ./tools
hgc tool i rg
hgc tool i markitdown --install-dir ./tools -- --offline
hgc tool update markitdown -- --offline
hgc tool uninstall playwright --install-dir ./tools
hgc profile i dev -T --dry-run
```

## Catalog schema and profile inheritance

```toml
[tool.playwright]
install = ["pnpm", "npm"]

[tool.ffmpeg]

[tool.rg]
package = "ripgrep"

[tool.markitdown]
install = ["uv"]
package = "markitdown[pdf,docx,pptx]"
```

| Field | Default | Meaning |
| --- | --- | --- |
| `enabled` | `true` | Set `false` in a profile to exclude an inherited workspace tool. |
| `command` | `<name>` | Executable name probed on `PATH` and verified after installation. |
| `package` | `<name>` | Package identifier (supports `pkg[extra1,extra2]` for `uv`). |
| `version` | `"*"` | Exact version, PEP 440 range (for example, `">=1.50,<2"`), or `"*"` (omitting accepts any version). |
| `install` | Platform native manager(s) | Ordered installer preference list (`pnpm`, `npm`, `uv`, `winget`, `brew`, `apt`, `dnf`, `pacman`, plus any non-portable `ToolInstallerBackend` registered in `ToolInstallerRegistry`). |
| `version_args` | `["--version"]` (`["-version"]` for `ffmpeg`) | Arguments passed when probing the executable's version. |
| `install_args` | `[]` | Extra argv tokens passed to the selected package manager on `install` and `upgrade`. |

Profiles inherit all `[tool.*]` declarations from `hagency-config.toml`. Matching tables in `profiles/<name>/config.toml` override individual fields (array fields replace the inherited array).

- **`tool add` (`a`)**: Creates or updates supplied fields (`--install`/`-i`/`--method`, `--version-arg`, and `--install-arg` are repeatable; supports `--dry-run`).
- **`tool remove` (`rm`)**: Deletes a declaration from `hagency-config.toml` or a profile-only table, or writes `enabled = false` when removing an inherited tool from a profile (supports `--dry-run`).

## Probing status (`tool list` / `ls`)

`tool list [NAME]` checks selected tools sequentially on `PATH` (up to 60 seconds per version command). Unknown tool names and invalid configurations are always errors:

```text
$ hgc tool ls playwright
Detected: playwright v1.55.0
    path: /usr/local/bin/playwright
    install: pnpm, npm
```

- **Headings and fields**: Shows `Detected: <name> [v<ver>]` when the executable runs (a working command with an unknown version satisfies an unconstrained `*` requirement) and `Undetected: <name>` when missing or failing to run. Empty fields and values equal to `<name>` are omitted; `configured_version` appears whenever a version constraint is unmet or unverified.
- **`--strict`**: Prints all selected results and exits `1` if any tool is missing, unavailable, or fails its version requirement.
- **`--no-probe`**: Reads effective declarations without running tools (filtered by both `NAME` and `--profile`; mutually exclusive with `--strict`).

## Installing, upgrading, and uninstalling

### Manager selection and package notes

`tool install` (`i`) reuses a compatible active or recorded installation when no extra installer arguments are passed, or installs the latest compatible stable release. `tool upgrade` (`update`, `u`) selects a compatible release again within the configured range, and `tool uninstall` removes the installed software while keeping its catalog declaration (`--dry-run` previews all three). Extra manager arguments can be passed after `--`, and installer output streams live as it runs.

Hagency selects the first available manager from `ToolInstallerRegistry` in declared `install` order (`apt` checks `apt-get`):

| Manager | Installation behavior |
| --- | --- |
| `pnpm`, `npm` | Install a global Node.js command (supports isolated `--install-dir`). `playwright` installs the `playwright` npm package; run `playwright install` separately when browser downloads are needed. |
| `uv` | Install an isolated Python tool environment with declared extras (supports `--install-dir`). `markitdown[pdf,docx,pptx]` ensures configured PDF, Word, and PowerPoint extras even when a base `uv` installation already exists. |
| `winget` | Select the exact Windows package ID. Hagency maps `ffmpeg` to `Gyan.FFmpeg` and `ripgrep` to `BurntSushi.ripgrep.MSVC`. Supports `--install-dir`. |
| `brew` | Select the matching macOS Homebrew formula. |
| `apt`, `dnf`, `pacman` | Install the distribution package (interactive terminals can authenticate with `sudo`; unattended runs need existing credentials or passwordless `sudo`). |
| Portable FFmpeg | For a new `ffmpeg` installation whose version or `--install-dir` destination the native manager cannot satisfy (or when no declared manager is installed), download, SHA-256-verify, and extract a Gyan Windows x64 build or Martin Riedl Linux/macOS (`amd64` / `arm64`) archive. Upgrades retain the recorded installation and manager. |

If the selected manager fails during execution, the error is reported directly without retrying later managers. `upgrade` and `uninstall` can also act on external installations when the manager identifies ownership of the package and matching executable.

### Locations, Git Bash `PATH`, receipts, and locks

- **Default roots and `--install-dir`**: Native Windows defaults new installations to `D:\hagency\<username>\tools` (falling back to `$XDG_DATA_HOME/hagency/tools` or `~/.local/share/hagency/tools`) and adds the executable directory to the user `PATH` for new terminals. Other platforms use each manager's global paths. An explicit `--install-dir` selects a separate installation even when another version is on `PATH`; system package managers that cannot relocate a generic package report the unsupported destination.
- **`PATH` reporting and Git Bash**: When the current shell resolves a different executable or none, `install` prints both `Installed:` and `PATH:` lines (including when reusing an existing copy). In an already open Git Bash session on Windows, prepend the reported directory to use it immediately:

```bash
export PATH="/d/hagency/$USERNAME/tools/bin:$PATH"
hgc tool ls markitdown
```

- **Receipts and `--forget`**: Verified installations are recorded in `$XDG_STATE_HOME/hagency/tools/installs.sqlite3` (use `--install-dir` to choose among multiple recorded copies; on Windows, `uninstall` removes a Hagency-published user `PATH` entry once no commands or recorded tools remain in that directory). If an installation was replaced manually or ownership can no longer be verified, run `hgc tool uninstall NAME --forget` (with `--install-dir` when needed, or `--dry-run` to preview) to discard the local receipt while keeping files and `PATH` entries in place — this also works after removing the catalog declaration.
- **Concurrency locks**: Separate tools can install concurrently; a concurrent operation on the same tool name, package, or command reports the lock conflict immediately and can be retried after the first operation finishes.

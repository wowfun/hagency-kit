# Troubleshooting

[CLI guide](../README.md) | [Configuration](configuration.md) | [Architecture](architecture.md)

## Common symptoms

| Symptom | Cause and resolution |
| --- | --- |
| `requires optional extra 'sftp'` or `'model-proxy'` | Base installations omit `paramiko` and `aiohttp`/`multidict`, and running `uv tool install` with a single extra replaces previously installed extras in that tool environment. Install `[all]` (`uv tool install -e 'tools/hagency-cli[all]'` from the Hagency Kit checkout, or `'hagency-cli[all]'` from a package index/wheel) so both extras remain active. |
| Missing configuration node | Run `hgc config init -r DIR` and check the active layers with `hgc config ls`. |
| Skills missing from `skill list` | Verify paths in `hgc source list` and fetch missing checkouts with `hgc source sync`. Discovery never fetches remote repositories, and skips `archive` / `archived` / `deprecated` segments unless an exact selector is given. |
| Ambiguous skill or source reference | Qualify as `SOURCE:selector`, pass `--source-name`, or narrow `--skill` / profile `include` selectors. Non-TTY `skill add` on a multi-skill source requires `--skill` or `--all`. |
| Skill destination differs from expectation | `--path` names the exact target container; `--dir` appends `.agents/skills`. Both resolve relative to the current working directory, not `--root`. |
| Refused to overwrite existing skill path | Independent (non-link) directories are never overwritten. Choose a different `--dir`/`--path` or remove the directory manually. |
| Windows symlink privilege error (`winerror 1314`) | Directory links default to junctions on Windows, but file links (`hgc ln -s`) or explicit `--link-mode symlink` require Windows Developer Mode or an elevated shell. For skill installation, use default junction mode or `-cp`. |
| `source sync` cannot fast-forward | Inspect local commits in the checkout. Pass `--reanchor` only when the checkout is clean, disposable, and local-only commits should be discarded. |
| SFTP profile is ambiguous | Specify `--profile NAME`, `--profile CONFIG:PROFILE` for nested profiles, or `--profile CONFIG:` for a base config without its `defaultProfile`. Temporary `REMOTE` endpoints cannot be combined with `--profile`. |
| SFTP sync misses an edit | Modification-time comparison uses whole seconds plus file size, so same-size edits within the same second are not detected (`--git-changed` filters candidate paths without forcing content hashing). |
| SFTP authentication or host-key failure | Ensure the server key is in `known_hosts`, load encrypted keys into `ssh-agent` / Pageant, and note that a Windows OpenSSH `RemoteCommand wsl` alias still exposes the Windows SFTP subsystem rather than WSL. |
| `purge` or `clean` previews without deleting | Non-TTY runs preview unless `--yes` (`-y`) is passed; TTY runs require interactive selection and confirmation. `--dry-run` always suppresses deletion even with `--yes`. |
| `clean` fails with `unsupported_platform` on Windows | Builtin automatic `clean` rules include Linux/WSL Agent sources. On Windows, select generic or project rules explicitly with `--rule` / `-r` (for example, `hgc file clean -r empty_directories ./`). |
| `model-proxy` fails to start or restart | Inspect the reported `service.log`, verify loopback `--host`, port availability, `.env` variables, and `<config-dir>/hooks/*.py`. Pass the same resolved config path and custom `--host`/`--port` flags on `restart`. |

## Dry-run behavior by command family

These previews still perform [first-run global initialization](configuration.md#configuration-nodes).

| Command family | `--dry-run` behavior |
| --- | --- |
| `config init/include/exclude`, `source add/remove`, `tool add/remove` | Validate inputs and print planned TOML or file actions without writing to disk. `source add --sync --dry-run` and `source sync --dry-run` perform no network fetches. |
| `skill add`, `config apply` | Perform no target writes or network fetches; conflicts are listed without prompting. `skill add` (with a skill or source input) can preview an unverified checkout; `skill add -P` and `config apply` require every selected checkout to exist. With `--with-tools`, tool actions are previewed after skills. |
| `tool install/upgrade/uninstall` | Resolve target manager, installation root, and ownership, then print planned package-manager commands (or `--forget` receipt removal) without executing them. |
| `file init` | Print the target `.vscode/sftp.json` path and template without creating files. |
| `file push/pull/sync` | Require the `sftp` extra; connect to the remote server, scan both trees, and perform CRLF/byte comparisons on candidate overwrites without writing or deleting files (clean `--git-changed` uploads return before connecting). |
| `file pack/apply` | `pack` scans and hashes selected local files without writing the ZIP; `apply` verifies the entire archive, manifest, and SHA-256 digests without modifying the destination. |
| `file purge`, `file clean` | Scan and present candidates without deleting. Without `--yes`, TTY runs still open the selection UI while skipping the destructive confirmation prompt; `--yes --dry-run` previews all eligible candidates non-interactively. |

`hgc ln`, `file rule`, `file purge --paths`, and `service model-proxy start/stop/restart` do not have a `--dry-run` mode.

## Exit codes and partial execution

| Exit code | Meaning |
| --- | --- |
| `0` | Command succeeded (including clean no-ops and interactive cleanup cancellation). |
| `1` | Configuration, environment, validation, missing optional extra, scan-timeout, or runtime operation failure. `skill check` and `tool check` return `1` for errors, or for warnings with `--strict`. |
| `2` | CLI usage or option validation error (mutually exclusive flags, missing required arguments, invalid rule/agent selection). |
| `130` | Interrupted by `Ctrl+C` (`SIGINT`) during cleanup scanning or prompts; cleanup never enters deletion after interruption. |

Batch operations are not transactional across independent items: `source sync` continues syncing remaining sources after a failure, `skill add` follows the [source acquisition rules](workspace/skills.md#accepted-input-forms-and-source-reuse), `config apply --with-tools` attempts every tool and reports all failures together, and `file` sync or cleanup may complete earlier paths before an I/O error. Check stderr and progress output before retrying.

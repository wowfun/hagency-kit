# Development

[CLI guide](../README.md) | [Architecture](architecture.md) | [Configuration](configuration.md)

## Lazy-import and API conventions

- **Deferred heavy imports**: Questionary is imported only when interactive prompts open. Paramiko is imported only when `SFTPRemote` connects (tested with Paramiko 3.5.1 and 4.0.0). `model_proxy.server` (`aiohttp` / `multidict`) is imported only by `hagency_cli.model_proxy.worker` or direct Python callers of the server module.
- **Public hook surface**: Hook-facing dataclasses and exceptions (`AuthPatch`, `HeaderPatch`, `HookInit`, `HookContext`, `HookReject`, `ModelProxyConfigError`, etc.) are re-exported from `hagency_cli.model_proxy` without importing `aiohttp`.
- **Focused UI protocols**: Domain operations interact with terminal prompts solely through narrow interfaces (`CleanupUI`, `SkillConflictUI`, `SkillSelectionUI`) and optional `OperationEvent` progress callbacks.

## Maintaining command help

- Keep `--help` usable from an empty directory without a workspace, network access, or optional extras.
- Give the root app and each command group a one-sentence summary; `CommandGroup` renders the command table and groups aliases on a single row (`source, s`, `apply, install, i`).
- Use leaf command docstrings to state outcome-affecting boundaries: write destinations, deletion scope, or whether `--dry-run` accesses the network.
- Keep flag explanations on the option declaration (`common_option` in `commands/options.py` for shared aliases, `typer.Option` for command-specific ones). Use Click's `\b` marker for short command examples.
- Give a shared option the same short alias wherever it appears. Aliases are case-sensitive and must be unique **within a command**: for example, `-p` means `--path` on installation commands and `--port` on the model proxy. SFTP uses `-p` for its endpoint profile and `-P` for its SSH port. In help and guides, put the canonical long name first, followed by other long names and then short aliases (for example `--install, --method, -i`). Specialized options can remain long-only.
- Update the matching guide under `docs/` and regenerate the plain-text help snapshots (`tests/fixtures/help/*.txt`) whenever command help changes:

```sh
HGC_UPDATE_HELP_SNAPSHOTS=1 uv run --frozen python -m unittest tests.test_kernel.CommandAssemblyTests.test_command_tree_help_matches_snapshots
```

## Filesystem and transport invariants

- **Connection-local SSH agents**: Explicit SFTP agent sockets are bound per connection without mutating `SSH_AUTH_SOCK`. Unix sockets honor the connection timeout; native Windows uses Paramiko's Pageant/OpenSSH discovery.
- **Symlink handling**: Online SFTP sync preserves symlink targets (including absolute and dangling links) without traversing through them. Offline sync bundles skip symlinks with a warning and record them in the bundle manifest.
- **Race-safe artifact removal**: Cleanup claims a unique temporary quarantine name for an emptied directory, verifies descriptor identity while keeping the descriptor open, and unlinks that temporary name so directories concurrently recreated at the original path are never removed. Any incomplete removal reports its `.hagency-cleanup-*` quarantine path.

## Validation

Run from `tools/hagency-cli` (the `dev` dependency group installs all extras):

```sh
uv run --frozen python -m unittest discover -s tests
uv lock --check
uv build --out-dir /tmp/hagency-cli-dist
git diff --check
```

The automated suite covers architectural import boundaries and cold `--help` isolation, plugin reconciliation and extra isolation, workspace discovery/sources/skills/profiles/tools lifecycle, cross-platform `ln -s`, SFTP planning/transfers/agents and offline ZIP bundles, cleanup rule DSL/scanning/cascades/revalidation, XDG path handling, and model-proxy protocol conversion, hooks, daemon control, and JSONL debug tracing.

### Platform and release checks

- Execute the test suite on both native Windows and Linux/WSL. Windows tests cover directory junctions and user `PATH` management; tests requiring Linux Agent `/proc` inventory, POSIX-only syscalls, or elevated Windows file-symlink privileges skip with an explicit reason when unavailable.
- Unit tests mock dependencies on the module that owns them. Mocked platform branches or local fake transports do not substitute for native OS or live server validation.
- Before release, verify both an editable checkout install and an isolated base-wheel install (`uv pip install dist/*.whl` without extras) outside any Hagency workspace.

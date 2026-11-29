# Development

[CLI guide](../README.md) | [Architecture](architecture.md) | [Configuration](configuration.md)

## Module ownership

| Package / Module | Ownership |
| --- | --- |
| `kernel/` | Manifests, API version negotiation, `Services`, `PluginRegistry`, `CommandSet`, capability registries, and `ErrorRendererRegistry` |
| `app.py` | Root Typer assembly and `hagency_cli.plugins` entry-point discovery |
| `builtin/` | Isolated builtin command/capability plugins, default workspace capability services, and first-party Python extra plugins (`sftp`, `model_proxy`) |
| `cli.py` | Process entrypoint, `active_services()` binding, completion shell detection override, and legacy `profile add/update` option normalization |
| `commands/` | Typer option declarations, shell completion, terminal diagnostics, Questionary UIs, and exit codes |
| `workspace/discovery.py` | Hagency workspace root discovery and `init` |
| `workspace/config.py` | Workspace and profile TOML encoding and atomic persistence |
| `workspace/sources.py` | Source definitions, checkout resolution, and Git synchronization |
| `workspace/skills.py` | Skill discovery, selector resolution, conflict handling, and symlink/junction/copy installation |
| `workspace/profiles.py` | Profile schema validation, selection inspection, application, and source reference checks |
| `workspace/source_inputs.py` | Read-only input classification and source reuse rules for `skill add` |
| `workspace/catalog.py` | Discoverable skill queries shared by commands and completion |
| `workspace/tool_catalog.py` | Effective tool declarations, TOML editing, version matching, and `PATH` probes |
| `workspace/tool_packages.py`, `tool_native.py`, `ffmpeg_portable.py` | Language package managers, system package managers, portable FFmpeg downloads, and executable ownership checks |
| `workspace/tool_state.py` | SQLite installation receipts, cross-process locks, and Windows user `PATH` publishing |
| `workspace/operations/` | Composed workflows for sources, skills, profiles, and tools |
| `files/links.py` | Cross-platform `ln -s` link and Windows directory junction creation |
| `files/sync/` | SFTP config parsing, local/remote scanning, diff planning, CRLF-aware content comparison, SFTP transport, and offline ZIP bundles |
| `files/purge/` | Purge scan-root resolution and the `--paths` editor workflow |
| `files/cleanup/` | Cleanup rule loading, expression DSL, project/Agent inspection, frozen plans, revalidation, and descriptor-safe deletion |
| `model_proxy/` | OpenAI Responses/Chat protocol conversion, provider adapters, hooks, daemon lifecycle, debug tracing, and aiohttp worker |
| `paths.py` | XDG config/state directory resolution and cross-platform path expansion |

File sync (`files/sync`) and cleanup (`files/purge`, `files/cleanup`) remain independent subsystems with no shared runtime coupling. See [Architecture](architecture.md) for plugin reconciliation, service dependency rules, and capability failure behavior.

## Lazy-import and API conventions

- **Deferred heavy imports**: Questionary is imported only when interactive prompts open. Paramiko is imported only when `SFTPRemote` connects (tested with Paramiko 3.5.1 and 4.0.0). `model_proxy.server` (`aiohttp` / `multidict`) is imported only by `hagency_cli.model_proxy.worker` or direct Python callers of the server module.
- **Public hook surface**: Hook-facing dataclasses and exceptions (`AuthPatch`, `HeaderPatch`, `HookInit`, `HookContext`, `HookReject`, `ModelProxyConfigError`, etc.) are re-exported from `hagency_cli.model_proxy` without importing `aiohttp`.
- **Focused UI protocols**: Domain operations interact with terminal prompts solely through narrow interfaces (`CleanupUI`, `SkillConflictUI`, `SkillSelectionUI`) and optional `OperationEvent` progress callbacks.

## Maintaining command help

- Keep `--help` usable from an empty directory without a workspace, network access, or optional extras.
- Give the root app and each command group a one-sentence summary; `CommandGroup` renders the command table and groups aliases on a single row (`source, s`, `apply, install, i`).
- Use leaf command docstrings to state outcome-affecting boundaries: write destinations, deletion scope, or whether `--dry-run` accesses the network.
- Keep flag explanations on `typer.Option(..., help=...)` and use Click's `\b` marker for short command examples.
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

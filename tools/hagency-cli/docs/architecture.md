# Architecture

[CLI guide](../README.md) | [Development](development.md) | [Configuration](configuration.md)

`hgc` is built around a terminal-free microkernel (`hagency_cli.kernel`), isolated in-process builtin and Python-extra plugins (`hagency_cli.builtin`), optional external entry-point plugins (`hagency_cli.plugins`), and domain packages (`workspace`, `files`, `model_proxy`) composed by plain operation functions. It uses no dependency-injection container or event bus.

## Architectural layers

```text
┌────────────────────────────────────────────────────────────────────┐
│ Entrypoint & Root Assembly (cli.py, app.py)                        │
│ Entry-point discovery · Legacy arg normalization · Typer root app  │
└───────────────────────────────┬────────────────────────────────────┘
                                │
┌───────────────────────────────▼────────────────────────────────────┐
│ Kernel (hagency_cli.kernel) — zero terminal or domain imports      │
│ PluginManifest · API compatibility · Services · PluginRegistry     │
│ CommandSet · Capability registries · ErrorRendererRegistry         │
└──────────┬───────────────────────────┬──────────────────┬──────────┘
           │ builtin                   │ python_extra     │ external
┌──────────▼───────────┐ ┌─────────────▼────────────┐ ┌───▼──────────────┐
│ Builtin Plugins      │ │ Optional Extra Plugins   │ │ Entry Points     │
│ core · sources ·     │ │ sftp (paramiko)          │ │ hagency_cli.     │
│ skills · tools ·     │ │ model_proxy (aiohttp)    │ │ plugins          │
│ profiles · files ·   │ │                          │ │                  │
│ service              │ │                          │ │                  │
└──────────┬───────────┘ └─────────────┬────────────┘ └───┬──────────────┘
           └───────────────────────────┼──────────────────┘
                                       ▼
┌────────────────────────────────────────────────────────────────────┐
│ Domain & Adapter Packages                                          │
│ commands/* (Typer/Questionary) · workspace/* · files/* ·           │
│ model_proxy/* · paths.py                                           │
└────────────────────────────────────────────────────────────────────┘
```

### Enforced dependency boundaries

AST and subprocess tests in `tests/test_architecture.py` and `tests/test_kernel.py` lock these invariants:

| Boundary | Rule |
| --- | --- |
| Kernel purity | Importing `hagency_cli.kernel` or its submodules in a fresh Python process loads none of `typer`, `questionary`, `rich`, `aiohttp`, `paramiko`, or `multidict`. `kernel` cannot import `commands`, `cli`, `app`, `builtin`, `workspace`, `files`, or `model_proxy`. |
| Domain silence | `workspace` and `files` cannot call `print`, `sys.exit`, `SystemExit`, or `__import__`, and cannot import `typer`, `questionary`, `rich`, `importlib`, `commands`, `cli`, `app`, or `builtin`. Operations return typed reports and emit optional `OperationEvent` callbacks. |
| Plugin isolation | Modules under `builtin/*.py` (aside from the `BUILTIN_PLUGINS` tuple in `builtin/__init__.py`) never import each other, `app`, or `cli`. |
| One-way workspace flow | `sources` and `skills` (across domain, operation, and command modules) never import `profiles`. `kernel`, `workspace`, and `files` contain no runtime import cycles. |
| Cold `--help` | Every `--help` path runs without spawning processes, opening sockets, prompting for input, resolving a workspace root, or importing `aiohttp`, `paramiko`, `questionary`, or `model_proxy.server`. |

## Plugin model and lifecycle

### Manifest and API version negotiation

Every plugin exposes a frozen `PluginManifest` and implements `apply(ctx: PluginContext) -> None`:

| Field | Type | Meaning |
| --- | --- | --- |
| `id` | `str` | Non-empty whitespace-free identifier (for example, `"hgc.builtin.sources"`). Duplicate IDs are rejected at registration. |
| `api` | `str` | Required host API version (`"1"`, `"^1"`, or `"^1.<minor>"`). Checked against `PLUGIN_API = "1.0"` (`plugin_major == host_major` and `plugin_minor <= host_minor`). |
| `origin` | `PluginOrigin` | `builtin`, `python_extra`, or `external` (third-party packages discovered from Python entry points under `hagency_cli.plugins`). |
| `requires` | `tuple[str, ...]` | Service names that must exist in `Services` before `apply()` runs. |
| `provides` | `tuple[str, ...]` | Service names that `apply()` must register via `ctx.provide()`. |
| `essential` | `bool` | When `True`, reconciliation raises `EssentialPluginError` if the enabled plugin does not reach `active`. External entry-point plugins are always non-essential. |

`ctx.provide(name, value)` rejects undeclared service names (`UndeclaredService`), and `_apply()` verifies that every service listed in `manifest.provides` was actually provided before marking the plugin `active`.

### Reconciliation state machine

`PluginRegistry` maintains five `PluginState` values:

| State | Meaning |
| --- | --- |
| `off` | Registered with `enabled=False`, or awaiting evaluation during `reconcile()`. |
| `pending` | Enabled, but one or more `requires` services were unavailable when reconciliation stabilized. Retried automatically if `reconcile()` is called again after new providers register. |
| `active` | `apply()` succeeded and all declared `provides` services are live in `Services`. |
| `failed` | Broken entry-point import, incompatible `api`, unhandled exception in `apply()`, or incomplete/undeclared `provides`. Host registrations made before the failure are unwound, including commands, renderers, and capabilities. Other plugins remain available. |
| `disposed` | Deactivated by `dispose_all()`, which runs optional `dispose()` hooks in reverse activation order, isolates hook errors, and unwinds host registrations in reverse order. |

### Runtime service lookup (`active_services`)

`build_registry()` and `create_app()` are pure: neither mutates module globals. The root command scopes the reconciled `Services` container to parsing and invocation, while `hagency_cli/__init__.py` registers a lazy default builder (`build_registry().services`) so standalone Python callers, isolated unit tests, and the detached `hagency_cli.model_proxy.worker` subprocess share the exact same default capabilities without per-consumer `None` fallbacks. Tests swap containers temporarily with `use_services(services)`, and `dispose_all()` / `services.withdraw()` immediately unregisters capabilities on the active map.

## Service graph and builtin plugins

The host pre-provides `commands` (`CommandSet`) and `errors` (`ErrorRendererRegistry`), registers `BUILTIN_PLUGINS`, and appends any installed `hagency_cli.plugins` entry points:

| Order | Plugin ID | Origin | `requires` | `provides` | Essential | Role |
| --- | --- | --- | --- | --- | --- | --- |
| 1 | `hgc.builtin.core` | `builtin` | `commands` | — | yes | Leaf commands `init` and `ln`. |
| 2 | `hgc.builtin.sources` | `builtin` | `commands`, `errors` | `sources` | yes | `source` (`s`) group, `DefaultSourcesService`, source error renderers. |
| 3 | `hgc.builtin.skills` | `builtin` | `commands`, `errors` | `skills` | yes | `skill` group, `DefaultSkillsService`, skill error renderers. |
| 4 | `hgc.builtin.tools` | `builtin` | `commands` | `tools`, `tool-installers` | yes | `tool` group, `DefaultToolsService`, default `ToolInstallerRegistry`. |
| 5 | `hgc.builtin.profiles` | `builtin` | `commands`, `errors`, `sources`, `skills`, `tools` | — | yes | `profile` (`p`) group, profile error renderers; registers source reference guards and profile loaders onto `sources` and `skills`. |
| 6 | `hgc.builtin.files` | `builtin` | `commands` | `cleanup-rules`, `sync-transports` | yes | `file` group, builtin `defaults.toml` rule pack, default unavailable `"sftp"` transport hint. |
| 7 | `hgc.extra.sftp` | `python_extra` | `sync-transports` | — | no | Registers `SFTPRemote` for `"sftp"` when `paramiko` is importable. |
| 8 | `hgc.builtin.service` | `builtin` | `commands` | `providers`, `model-proxy-runtime` | yes | `service` group, lazy `ProviderRegistry` (`openai`, `openai_compatible`), unbound `ModelProxyRuntimeSlot`. |
| 9 | `hgc.extra.model_proxy` | `python_extra` | `model-proxy-runtime` | — | no | Binds `hagency_cli.model_proxy.worker` when `aiohttp` is importable. |

### Breaking the `sources` / `skills` ↔ `profiles` cycle

`source remove` checks whether profiles reference a source, `source sync --profile` expands a profile's sources, and `skill list --profile` filters by a profile's skill table, while `profile` itself depends on `sources`, `skills`, and `tools`. To preserve a strict DAG without failing open in standalone Python calls:

1. `SourcesService` exposes `register_reference_finder()` and `register_profile_sources_resolver()`; `DefaultSourcesService`, `DefaultSkillsService`, and `DefaultToolsService` live alongside their owning plugins in `builtin/`.
2. When `hgc.builtin.profiles` activates, it registers `find_profile_source_references` and `read_profile_config` onto `sources` and `skills`.
3. `remove_source` and `sync_selected_sources` require `SourcesService` (failing closed if withdrawn) and receive the full builtin registry automatically through `active_services()`.

## Contributions and error dispatch

### Commands and aliases (`CommandContribution`, `CommandSet`)

- Root groups, leaf commands, root aliases (`s -> source`, `p -> profile`), and group-scoped subcommand aliases are stored in `CommandSet`. Each `CommandContribution` carries an explicit `order` (`10..80` for builtins, `100` default for external plugins) so root `--help` ordering never depends on plugin registration or `reconcile()` order.
- `@aliased_command` records subcommand alias pairs next to each group command; `CommandContribution` transfers them into `CommandSet`, rejecting duplicate names or self-aliases.
- `CommandGroup.format_commands()`, legacy `profile add/update` option normalization, `@command_errors` path canonicalization, and shell completion all read from `CommandSet`.

### Typed error rendering (`ErrorRendererRegistry`)

- CLI callbacks decorated with `@command_errors` catch `WorkspaceError`, derive the canonical `command_path` dynamically from Click's active `Context` (normalizing root and subcommand aliases such as `hgc p i` -> `("profile", "apply")`), and pass `ErrorRenderContext(command_path, params)` to `render_command_error`.
- `ErrorRendererRegistry.render()` walks the exception's MRO and invokes registered renderers in reverse registration order. Each renderer inspects `ctx.command_path` and `ctx.params` as needed and returns `None` when it does not apply; if all matching renderers decline, rendering falls through to `str(error)`.

## Capability registries and failure semantics

| Service | Registry | Behavior |
| --- | --- | --- |
| `cleanup-rules` | `CleanupRulePackRegistry` | Fail-closed: accepts `Path` or dynamic `Callable[[], Path]` entries. Every registered rule pack is hashed into `RulesSnapshot.files` and revalidated before deletion; any missing or malformed pack aborts `file clean`, `purge`, and `rule`. |
| `sync-transports` | `SyncTransportRegistry` | Fail-closed: resolved once after CLI flag validation (`FileSyncUsageError` still exits `2`) in both config and temporary-endpoint modes before reading `.vscode/sftp.json` or scanning files. |
| `tool-installers` | `ToolInstallerRegistry` | Candidate-selection fallback across `ToolInstallerBackend` entries typed by `ToolInstallerKind` (`language`, `native`, `portable`). `tool_catalog.effective_tools()` validates `install` methods against `declarable_methods()`, so plugin-registered backends work end-to-end. Runtime errors from a selected manager are not retried across managers. |
| `providers` | `ProviderRegistry` | Fail-closed: consulted in both the CLI process and `model_proxy/worker.py` (with fallback to in-tree `model_proxy/providers/<name>.py` modules), validating protocol, path, and header invariants before routing. |
| `model-proxy-runtime` | `ModelProxyRuntimeSlot` | Fail-closed: verified in `start_model_proxy()` and `restart_model_proxy()` before acquiring control locks or spawning the worker subprocess. |

## Python extras packaging

`pyproject.toml` keeps optional transport/HTTP dependencies out of the base install (`sftp` -> `paramiko`; `model-proxy` -> `aiohttp`, `multidict`; `all` -> both; see [CLI installation](../README.md#installation-and-python-extras)). When a gated command runs without its extra, `--help` remains unaffected while execution exits `1` via the shared `missing_extra_hint()` helper recommending `'hagency-cli[all]'` (`uv tool install -e 'tools/hagency-cli[all]'` from a checkout) so installing one extra never replaces another.

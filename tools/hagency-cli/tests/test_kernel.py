from __future__ import annotations

import contextlib
import io
import os
import subprocess
import sys
import tempfile
import textwrap
import unittest
from tests.support import IsolatedConfig
from collections.abc import Iterator
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from typer._click.core import Context
from typer.main import get_command

from hagency_cli import cli
from hagency_cli.app import (
    PLUGIN_ENTRY_POINT_GROUP,
    build_registry,
    create_app,
)
from hagency_cli.builtin import BUILTIN_PLUGINS
from hagency_cli.commands.options import SHORT_OPTIONS
from hagency_cli.commands.shared import CommandGroup, render_command_error
from hagency_cli.files.cleanup.config import (
    DEFAULTS_PATH,
    CleanupConfigError,
    configuration_unchanged,
    load_rules,
)
from hagency_cli.files.sync.models import (
    FileSyncConfigError,
    FileSyncUsageError,
    SyncDirection,
)
from hagency_cli.files.sync.operations import sync_workspace_files
from hagency_cli.kernel.capabilities import (
    ALL_EXTRAS_INSTALL_HINT,
    SERVICE_CLEANUP_RULES,
    SERVICE_PROVIDERS,
    SERVICE_SYNC_TRANSPORTS,
    SERVICE_TOOL_INSTALLERS,
    CleanupRulePackRegistry,
    ProviderRegistry,
    SyncTransportRegistry,
    ToolInstallerBackend,
    ToolInstallerKind,
)
from hagency_cli.kernel.contributions import (
    SERVICE_COMMANDS,
    CommandContribution,
    CommandSet,
)
from hagency_cli.kernel.errors import ErrorRenderContext, ErrorRendererRegistry
from hagency_cli.kernel.manifest import (
    PLUGIN_API,
    PluginManifest,
    PluginOrigin,
    PluginState,
    api_compatible,
)
from hagency_cli.kernel.plugin import PluginContext
from hagency_cli.kernel.registry import EssentialPluginError, PluginRegistry
from hagency_cli.kernel.services import (
    DuplicateService,
    MissingService,
    Services,
    active_services,
    use_services,
)
from hagency_cli.model_proxy.providers.base import (
    PROTOCOL_CHAT,
    ProviderAdapter,
)
from hagency_cli.workspace.discovery import init_config_node, resolve_writable_node
from hagency_cli.workspace.config import write_toml
from hagency_cli.workspace.errors import (
    SkillNameConflictError,
    SkillSymlinkError,
    SourceBatchError,
    SourceNotReadyError,
    WorkspaceError,
)
from hagency_cli.workspace.operations import tools as tools_ops
from hagency_cli.workspace.operations.sources import add_source, remove_source
from hagency_cli.workspace.tool_catalog import Status, effective_tools

PACKAGE = Path(cli.__file__).parent
FIXTURES = Path(__file__).resolve().parent / "fixtures" / "help"


class _DummyPlugin:
    def __init__(
        self,
        manifest: PluginManifest,
        *,
        on_apply=None,
        on_dispose=None,
    ) -> None:
        self.manifest = manifest
        self._on_apply = on_apply
        self._on_dispose = on_dispose

    def apply(self, ctx: PluginContext) -> None:
        if self._on_apply is not None:
            self._on_apply(ctx)

    def dispose(self) -> None:
        if self._on_dispose is not None:
            self._on_dispose()


def _command_contexts(
    command, path: tuple[str, ...] = (), parent: Context | None = None
) -> Iterator[tuple[tuple[str, ...], Context]]:
    with command.make_context(
        path[-1] if path else "hgc",
        [],
        parent=parent,
        terminal_width=80,
        color=False,
        resilient_parsing=True,
    ) as ctx:
        yield path, ctx
        if hasattr(command, "list_commands"):
            aliases = CommandGroup.aliases_for(path[-1] if path else None)
            for name in command.list_commands(ctx):
                child = command.get_command(ctx, name)
                if name not in aliases and child is not None and not child.hidden:
                    yield from _command_contexts(child, (*path, name), ctx)


class PluginRegistryTests(IsolatedConfig, unittest.TestCase):
    def test_applies_in_registration_order(self) -> None:
        order: list[str] = []
        registry = PluginRegistry()
        for name in ("first", "second", "third"):
            registry.register(
                _DummyPlugin(
                    PluginManifest(id=name),
                    on_apply=lambda _ctx, n=name: order.append(n),
                )
            )
        registry.reconcile()
        self.assertEqual(order, ["first", "second", "third"])
        self.assertTrue(
            all(
                state is PluginState.ACTIVE
                for _m, state, _err in registry.statuses().values()
            )
        )

    def test_pending_until_required_service_exists_across_passes_and_calls(
        self,
    ) -> None:
        order: list[str] = []
        registry = PluginRegistry()
        registry.register(
            _DummyPlugin(
                PluginManifest(id="consumer", requires=("db",)),
                on_apply=lambda ctx: (
                    ctx.services.require("db"),
                    order.append("consumer"),
                ),
            )
        )
        registry.reconcile()
        self.assertEqual(registry.statuses()["consumer"][1], PluginState.PENDING)

        registry.register(
            _DummyPlugin(
                PluginManifest(id="provider", provides=("db",)),
                on_apply=lambda ctx: (
                    ctx.provide("db", {"ready": True}),
                    order.append("provider"),
                ),
            )
        )
        registry.reconcile()
        self.assertEqual(order, ["provider", "consumer"])
        statuses = registry.statuses()
        self.assertEqual(statuses["provider"][1], PluginState.ACTIVE)
        self.assertEqual(statuses["consumer"][1], PluginState.ACTIVE)
        self.assertIsNone(statuses["consumer"][2])

    def test_plugin_with_missing_service_is_pending(self) -> None:
        registry = PluginRegistry()
        registry.register(
            _DummyPlugin(PluginManifest(id="orphan", requires=("alpha", "beta")))
        )
        registry.reconcile()
        _manifest, state, error = registry.statuses()["orphan"]
        self.assertEqual(state, PluginState.PENDING)
        self.assertEqual(error, "missing services: alpha, beta")

    def test_disabled_plugin_remains_off(self) -> None:
        registry = PluginRegistry()
        registry.register(
            _DummyPlugin(
                PluginManifest(id="disabled", provides=("svc",)),
                on_apply=lambda ctx: ctx.provide("svc", 1),
            ),
            enabled=False,
        )
        registry.reconcile()
        self.assertEqual(registry.statuses()["disabled"][1], PluginState.OFF)
        self.assertFalse(registry.services.has("svc"))

    def test_failed_plugin_is_isolated_and_withdraws_partial_services(self) -> None:
        def broken_apply(ctx: PluginContext) -> None:
            ctx.provide("partial", object())
            raise RuntimeError("boom")

        registry = PluginRegistry()
        registry.register(
            _DummyPlugin(
                PluginManifest(id="broken", provides=("partial",)),
                on_apply=broken_apply,
            )
        )
        registry.register(
            _DummyPlugin(
                PluginManifest(id="healthy", provides=("ok",)),
                on_apply=lambda ctx: ctx.provide("ok", True),
            )
        )
        registry.reconcile()
        statuses = registry.statuses()
        self.assertEqual(statuses["broken"][1], PluginState.FAILED)
        self.assertIn("RuntimeError: boom", statuses["broken"][2] or "")
        self.assertFalse(registry.services.has("partial"))
        self.assertEqual(statuses["healthy"][1], PluginState.ACTIVE)
        self.assertTrue(registry.services.has("ok"))

    def test_undeclared_or_incomplete_provides_marks_failed(self) -> None:
        registry = PluginRegistry()
        registry.register(
            _DummyPlugin(
                PluginManifest(id="undeclared"),
                on_apply=lambda ctx: ctx.provide("secret", 1),
            )
        )
        registry.register(
            _DummyPlugin(
                PluginManifest(id="incomplete", provides=("promised",)),
                on_apply=lambda _ctx: None,
            )
        )
        registry.reconcile()
        statuses = registry.statuses()
        self.assertEqual(statuses["undeclared"][1], PluginState.FAILED)
        self.assertIn("UndeclaredService", statuses["undeclared"][2] or "")
        self.assertEqual(statuses["incomplete"][1], PluginState.FAILED)
        self.assertIn("promised", statuses["incomplete"][2] or "")

    def test_essential_plugin_failure_raises_essential_plugin_error(self) -> None:
        registry = PluginRegistry()
        registry.register(
            _DummyPlugin(
                PluginManifest(id="core", requires=("missing",), essential=True)
            )
        )
        with self.assertRaises(EssentialPluginError) as ctx:
            registry.reconcile()
        self.assertEqual(ctx.exception.plugin_id, "core")
        self.assertEqual(ctx.exception.state, PluginState.PENDING)

    def test_dispose_runs_in_reverse_order_and_isolates_errors(self) -> None:
        disposed: list[str] = []

        def fail_dispose() -> None:
            disposed.append("second")
            raise ValueError("cleanup error")

        registry = PluginRegistry()
        registry.register(
            _DummyPlugin(
                PluginManifest(id="first", provides=("a",)),
                on_apply=lambda ctx: ctx.provide("a", 1),
                on_dispose=lambda: disposed.append("first"),
            )
        )
        registry.register(
            _DummyPlugin(
                PluginManifest(id="second", requires=("a",), provides=("b",)),
                on_apply=lambda ctx: ctx.provide("b", 2),
                on_dispose=fail_dispose,
            )
        )
        registry.reconcile()
        errors = registry.dispose_all()
        self.assertEqual(disposed, ["second", "first"])
        self.assertEqual(len(errors), 1)
        self.assertIn("second: ValueError: cleanup error", errors[0])
        self.assertFalse(registry.services.has("a"))
        self.assertFalse(registry.services.has("b"))
        for _manifest, state, _err in registry.statuses().values():
            self.assertEqual(state, PluginState.DISPOSED)

    def test_duplicate_or_invalid_plugin_id_and_services_rejected(self) -> None:
        registry = PluginRegistry()
        for invalid in ("", "has space", "tab\tid"):
            with self.assertRaises(ValueError):
                registry.register(_DummyPlugin(PluginManifest(id=invalid)))
        registry.register(_DummyPlugin(PluginManifest(id="dup")))
        with self.assertRaises(ValueError):
            registry.register(_DummyPlugin(PluginManifest(id="dup")))
        with self.assertRaises(MissingService):
            registry.services.require("nonexistent")
        registry.services.provide("x", 1)
        with self.assertRaises(DuplicateService):
            registry.services.provide("x", 2)

    def test_api_compatibility_matrix(self) -> None:
        for ok in ("1", "^1", "1.0", "^1.0"):
            self.assertTrue(api_compatible(ok, PLUGIN_API), ok)
        self.assertTrue(api_compatible("^1.1", "1.2"))
        for bad in ("^1.2", "2", "^2", "0", "^0.9", "", "v1", "1.2.3"):
            self.assertFalse(api_compatible(bad, "1.0"), bad)

        registry = PluginRegistry()
        registry.register(_DummyPlugin(PluginManifest(id="v2", api="^2")))
        registry.reconcile()
        self.assertEqual(registry.statuses()["v2"][1], PluginState.FAILED)

    def test_command_set_rejects_duplicate_command_and_alias_names(self) -> None:
        commands = CommandSet()
        commands.add(
            CommandContribution(
                "source",
                lambda: None,
                aliases=("s",),
                subcommand_aliases=(("ls", "list"),),
            )
        )
        with self.assertRaises(ValueError):
            commands.add(CommandContribution("source", lambda: None))
        with self.assertRaises(ValueError):
            commands.add(CommandContribution("other", lambda: None, aliases=("s",)))
        with self.assertRaises(ValueError):
            commands.add(
                CommandContribution(
                    "bad",
                    lambda: None,
                    subcommand_aliases=(("ls", "list"), ("ls", "show")),
                )
            )


class CommandAssemblyTests(IsolatedConfig, unittest.TestCase):
    def test_builtin_registry_and_command_ordering_are_deterministic(
        self,
    ) -> None:
        before = active_services()
        registry = build_registry(include_external=False)
        self.assertIs(active_services(), before)
        self.assertIsNot(registry.services, before)

        statuses = registry.statuses()
        self.assertEqual(
            set(statuses), {plugin.manifest.id for plugin in BUILTIN_PLUGINS}
        )
        for plugin_id, (manifest, state, error) in statuses.items():
            self.assertEqual(state, PluginState.ACTIVE, (plugin_id, error))
            if plugin_id.startswith("hgc.extra."):
                self.assertEqual(manifest.origin, PluginOrigin.PYTHON_EXTRA)
            else:
                self.assertEqual(manifest.origin, PluginOrigin.BUILTIN)

        # Reordering BUILTIN_PLUGINS preserves exact root command order.
        reversed_registry = build_registry(tuple(reversed(BUILTIN_PLUGINS)))
        forward_commands = [
            item.name
            for item in registry.services.require(SERVICE_COMMANDS)  # type: ignore[union-attr]
        ]
        reversed_commands = [
            item.name
            for item in reversed_registry.services.require(SERVICE_COMMANDS)  # type: ignore[union-attr]
        ]
        self.assertEqual(
            forward_commands,
            ["config", "ln", "source", "skill", "tool", "file", "service"],
        )
        self.assertEqual(reversed_commands, forward_commands)

        mini = PluginRegistry()
        mini_commands = CommandSet()
        mini_commands.add(
            CommandContribution(
                "ping", lambda: None, aliases=("pg",), short_help="Ping."
            )
        )
        mini.services.provide(SERVICE_COMMANDS, mini_commands)
        mini_app = create_app(mini)
        self.assertIs(active_services(), before)
        with use_services(mini.services):
            self.assertEqual(CommandGroup.aliases_for(None), {"pg": "ping"})
            self.assertIsNotNone(mini_app)
        self.assertEqual(CommandGroup.aliases_for(None)["s"], "source")

    def test_external_entry_point_discovery_loads_plugins_and_isolates_broken_ones(
        self,
    ) -> None:
        ext_plugin = _DummyPlugin(
            PluginManifest(
                id="acme.hello",
                requires=(SERVICE_COMMANDS, SERVICE_PROVIDERS),
            ),
            on_apply=lambda ctx: (
                ctx.services.require(SERVICE_COMMANDS).add(  # type: ignore[attr-defined]
                    CommandContribution("hello", lambda: None, short_help="Say hello.")
                ),
                ctx.services.require(SERVICE_PROVIDERS).register(  # type: ignore[attr-defined]
                    "acme",
                    ProviderAdapter(
                        name="acme",
                        default_protocol=PROTOCOL_CHAT,
                        default_base_url="https://api.acme.example/v1",
                    ),
                ),
            ),
        )
        good_ep = SimpleNamespace(name="acme", load=lambda: ext_plugin)
        bad_ep = SimpleNamespace(
            name="broken_ep",
            load=lambda: (_ for _ in ()).throw(ImportError("missing vendor sdk")),
        )

        with mock.patch(
            "hagency_cli.app.entry_points",
            side_effect=lambda *, group: (
                (good_ep, bad_ep) if group == PLUGIN_ENTRY_POINT_GROUP else ()
            ),
        ):
            registry = build_registry()

        statuses = registry.statuses()
        self.assertEqual(statuses["acme.hello"][0].origin, PluginOrigin.EXTERNAL)
        self.assertEqual(statuses["acme.hello"][1], PluginState.ACTIVE)
        self.assertEqual(
            statuses["hgc.external.broken_ep"][0].origin, PluginOrigin.EXTERNAL
        )
        self.assertEqual(statuses["hgc.external.broken_ep"][1], PluginState.FAILED)
        self.assertIn("missing vendor sdk", statuses["hgc.external.broken_ep"][2] or "")

        providers = registry.services.require(SERVICE_PROVIDERS)
        self.assertIsInstance(providers, ProviderRegistry)
        assert isinstance(providers, ProviderRegistry)
        self.assertIsNotNone(providers.get("acme"))

    def test_optional_entry_point_cannot_override_builtin_or_keep_partial_commands(
        self,
    ) -> None:
        def partial(ctx):
            ctx.services.require(SERVICE_COMMANDS).add(
                CommandContribution("partial", lambda: None)
            )
            ctx.services.require(SERVICE_PROVIDERS).register("partial", object())
            raise RuntimeError("activation failed")

        failing = _DummyPlugin(
            PluginManifest(
                "example.partial",
                origin=PluginOrigin.EXTERNAL,
                essential=True,
                requires=(SERVICE_COMMANDS, SERVICE_PROVIDERS),
            ),
            on_apply=partial,
        )
        duplicate = _DummyPlugin(BUILTIN_PLUGINS[0].manifest)
        entries = (
            SimpleNamespace(name="duplicate", load=lambda: duplicate),
            SimpleNamespace(name="partial", load=lambda: failing),
        )
        with mock.patch("hagency_cli.app.entry_points", return_value=entries):
            registry = build_registry()
        self.assertEqual(registry.statuses()["example.partial"][1], PluginState.FAILED)
        self.assertEqual(
            registry.statuses()["hgc.external.duplicate"][1], PluginState.FAILED
        )
        self.assertNotIn("partial", get_command(create_app(registry)).commands)
        self.assertIsNone(registry.services.require(SERVICE_PROVIDERS).get("partial"))

    def test_common_option_aliases_are_consistent_unique_and_long_first(self) -> None:
        for path, ctx in _command_contexts(get_command(cli.app)):
            with self.subTest(path=path):
                used = set()
                help_text = ctx.get_help()
                for param in ctx.command.get_params(ctx):
                    if param.param_type_name != "option":
                        continue
                    for name in (*param.opts, *param.secondary_opts):
                        self.assertNotIn(name, used)
                        used.add(name)
                    longs = [name for name in param.opts if name.startswith("--")]
                    shorts = [name for name in param.opts if not name.startswith("--")]
                    self.assertTrue(longs, param.opts)
                    if longs[0] in SHORT_OPTIONS:
                        aliases = SHORT_OPTIONS
                        if path[:1] == ("file",) and path[-1] in {"push", "pull", "sync", "pack"}:
                            aliases = {**aliases, "--profile": "-p", "--port": "-P"}
                        self.assertEqual(shorts, [aliases[longs[0]]])
                    if not param.hidden:
                        self.assertIn(", ".join([*longs, *shorts]), help_text)
                self.assertTrue({"--help", "-h"} <= used)

    def test_command_tree_help_matches_snapshots(self) -> None:
        rendered = {
            ("__".join(path) or "root") + ".txt": ctx.get_help() + "\n"
            for path, ctx in _command_contexts(get_command(cli.app))
        }
        self.assertGreater(len(rendered), 0)

        if os.environ.get("HGC_UPDATE_HELP_SNAPSHOTS") == "1":
            FIXTURES.mkdir(parents=True, exist_ok=True)
            for existing in FIXTURES.iterdir():
                if existing.name not in rendered:
                    existing.unlink()
            for filename, content in rendered.items():
                target = FIXTURES / filename
                if not target.is_file() or target.read_bytes() != content.encode("utf-8"):
                    target.write_text(content, encoding="utf-8", newline="\n")

        existing_files = {path.name for path in FIXTURES.iterdir() if path.is_file()}
        self.assertEqual(
            set(rendered),
            existing_files,
            "Help snapshot set drifted from Click command tree; regenerate with "
            "HGC_UPDATE_HELP_SNAPSHOTS=1",
        )
        for filename, actual in rendered.items():
            with self.subTest(snapshot=filename):
                expected = (FIXTURES / filename).read_text(encoding="utf-8")
                self.assertEqual(actual, expected)


class CapabilitySeamTests(IsolatedConfig, unittest.TestCase):
    def test_dispose_withdraws_services_and_reaches_consumers(self) -> None:
        registry = build_registry(include_external=False)
        with use_services(registry.services), tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            self.assertTrue(len(load_rules(cwd=root).rules) > 0)
            registry.dispose_all()
            with self.assertRaisesRegex(
                CleanupConfigError, "no cleanup rule packs registered"
            ):
                load_rules(cwd=root)
            with self.assertRaisesRegex(
                FileSyncConfigError, "sync transport 'sftp' is not available"
            ):
                sync_workspace_files(
                    root,
                    SyncDirection.LOCAL_TO_REMOTE,
                    remote_endpoint="user@host:/srv/app",
                    dry_run=True,
                )

    def test_remove_source_enforces_profile_reference_guard_standalone_and_fails_closed_when_empty(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            alpha = root / "alpha-src"
            (alpha / "demo").mkdir(parents=True)
            (alpha / "demo" / "SKILL.md").write_text("fixture", encoding="utf-8")
            init_config_node(resolve_writable_node(root, root_value=root), force=False, dry_run=False)
            add_source(
                source_value="alpha",
                name_value=None,
                url_value=None,
                path_value=str(alpha),
                ref_value=None,
                remote_name=None,
                sync=False,
                root_value=str(root),
                dry_run=False,
            )
            write_toml(root / ".agents/config/hagency/profiles/content/config.toml", {"skill": {"alpha": {}}})

            # 1. Empty Services fails closed instead of silently skipping reference checks.
            with use_services(Services()):
                with self.assertRaisesRegex(
                    WorkspaceError, "source support is not enabled"
                ):
                    remove_source(
                        name="alpha",
                        force=False,
                        root_value=str(root),
                        dry_run=False,
                    )

            # 2. Fresh standalone Python process (never importing hagency_cli.cli) blocks removal.
            standalone_check = textwrap.dedent(
                f"""
                import sys
                from hagency_cli.workspace.errors import WorkspaceError
                from hagency_cli.workspace.operations.sources import remove_source

                assert 'hagency_cli.cli' not in sys.modules
                try:
                    remove_source(
                        name='alpha',
                        force=False,
                        root_value={str(root)!r},
                        dry_run=False,
                    )
                except WorkspaceError as exc:
                    assert 'referenced by' in str(exc), exc
                else:
                    raise AssertionError('remove_source failed open without cli import!')
                """
            )
            proc = subprocess.run(
                [sys.executable, "-c", standalone_check],
                env={**os.environ, "PYTHONPATH": str(PACKAGE.parent)},
                capture_output=True,
                text=True,
                check=False,
            )
            self.assertEqual(proc.returncode, 0, proc.stderr)

            # 3. CLI also blocks without --force, and succeeds with --force while retaining profile.
            out, err = io.StringIO(), io.StringIO()
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                with self.assertRaises(SystemExit) as exited:
                    cli.main(["source", "rm", "alpha", "-r", str(root)])
            self.assertEqual(exited.exception.code, 1)
            self.assertIn("is referenced by", err.getvalue())

            remove_source(name="alpha", force=True, root_value=str(root), dry_run=False)
            self.assertTrue((root / ".agents/config/hagency/profiles/content/config.toml").is_file())

    def test_cleanup_rule_pack_is_fail_closed_and_tracks_signatures(
        self,
    ) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            pack_path = root / "custom-pack.toml"
            pack_path.write_text(
                textwrap.dedent(
                    """
                    schema_version = 1
                    [[rules]]
                    id = "purge.custom_tmp"
                    match = 'source="project" & glob="*.customtmp"'
                    """
                ).lstrip(),
                encoding="utf-8",
            )
            services = Services()
            packs = CleanupRulePackRegistry()
            packs.register("hgc.builtin.defaults", DEFAULTS_PATH)
            packs.register("custom.pack", pack_path)
            services.provide(SERVICE_CLEANUP_RULES, packs)

            with use_services(services):
                snapshot = load_rules(cwd=root)
                self.assertIn("purge.custom_tmp", {r.id for r in snapshot.rules})
                self.assertTrue(configuration_unchanged(snapshot))
                pack_path.write_text("schema_version = 1\n", encoding="utf-8")
                self.assertFalse(configuration_unchanged(snapshot))

            broken_services = Services()
            broken = CleanupRulePackRegistry()
            broken.register("hgc.builtin.defaults", DEFAULTS_PATH)
            broken.register("missing.pack", root / "does-not-exist.toml")
            broken_services.provide(SERVICE_CLEANUP_RULES, broken)
            with use_services(broken_services):
                with self.assertRaises(CleanupConfigError):
                    load_rules(cwd=root)

    def test_sync_transport_validates_usage_before_failing_closed_in_both_modes(
        self,
    ) -> None:
        services = Services()
        empty = SyncTransportRegistry()
        empty.register_unavailable("sftp", "custom sftp unavailable message")
        services.provide(SERVICE_SYNC_TRANSPORTS, empty)

        with use_services(services), tempfile.TemporaryDirectory() as tmp:
            root = Path(tmp)
            with self.assertRaises(FileSyncUsageError):
                sync_workspace_files(
                    root,
                    SyncDirection.BOTH,
                    remote_endpoint="user@host:/srv/app",
                    delete=True,
                )
            for endpoint in (None, "user@host:/srv/app"):
                with self.subTest(endpoint=endpoint):
                    with self.assertRaises(FileSyncConfigError) as ctx:
                        sync_workspace_files(
                            root,
                            SyncDirection.LOCAL_TO_REMOTE,
                            remote_endpoint=endpoint,
                            dry_run=True,
                        )
                    self.assertIn("custom sftp unavailable message", str(ctx.exception))

    def test_custom_tool_installer_backend_works_end_to_end(self) -> None:
        with tempfile.TemporaryDirectory() as tmp:
            install_root = Path(tmp) / "tools"
            installed_bin = install_root / "cargo" / "bin" / "ripgrep-custom"
            applied_actions: list[tuple[str, Path | None]] = []

            def apply_cargo(req) -> tuple[Path | None, str | None]:
                applied_actions.append((req.action, req.root))
                if req.action == "uninstall":
                    installed_bin.unlink(missing_ok=True)
                    return None, None
                installed_bin.parent.mkdir(parents=True, exist_ok=True)
                installed_bin.touch()
                return installed_bin, None

            installers = tools_ops.build_default_tool_installers()
            installers.register(
                ToolInstallerBackend(
                    name="cargo",
                    kind=ToolInstallerKind.LANGUAGE,
                    is_available=lambda: True,
                    owned_entry=lambda _tool, _root: (
                        installed_bin if installed_bin.is_file() else None
                    ),
                    apply_change=apply_cargo,
                    supports_custom_root=True,
                )
            )
            services = Services()
            services.provide(SERVICE_TOOL_INSTALLERS, installers)

            with (
                use_services(services),
                mock.patch.object(tools_ops, "active_path", return_value=None),
                mock.patch.object(tools_ops, "choose_receipt", return_value=None),
                mock.patch.object(
                    tools_ops,
                    "probe",
                    return_value=Status(installed_bin, None, "available"),
                ),
                mock.patch.object(tools_ops, "record_install") as record_mock,
            ):
                declared = effective_tools(
                    {
                        "tool": {
                            "rg": {
                                "command": "ripgrep-custom",
                                "install": ["cargo"],
                            }
                        }
                    },
                    {},
                )
                self.assertEqual(declared["rg"].methods, ("cargo",))
                tools_ops.manage_tool(
                    declared["rg"], "install", install_dir=str(install_root)
                )
                self.assertEqual(applied_actions, [("install", install_root.resolve())])
                record_mock.assert_called_once()

    def test_workspace_error_rendering_and_click_context_alias_routing(
        self,
    ) -> None:
        conflict = SkillNameConflictError("dup", ("a:dup", "b:dup"))
        self.assertIn(
            "use an exact --skill selector",
            render_command_error(
                conflict, ErrorRenderContext(command_path=("skill", "add"))
            ),
        )
        self.assertIn(
            "narrow the skill include selector",
            render_command_error(
                conflict,
                ErrorRenderContext(
                    command_path=("skill", "add"), params={"profile": "dev"}
                ),
            ),
        )
        self.assertIn(
            "--link-mode junction, or use -cp",
            render_command_error(
                SkillSymlinkError("denied", windows=True),
                ErrorRenderContext(command_path=("skill", "add")),
            ),
        )
        for sub in ("list", "add", "update", "remove", "show", "apply"):
            self.assertIn(
                "narrow the skill include selector",
                render_command_error(
                    conflict, ErrorRenderContext(command_path=("config", sub))
                ),
            )
        self.assertEqual(
            render_command_error(conflict, ErrorRenderContext()), str(conflict)
        )

        # Verify Click context derives canonical command_path even through root + subcommand aliases!
        with (
            mock.patch(
                "hagency_cli.commands.config.apply_config_to_directory",
                side_effect=SkillSymlinkError("denied", windows=True),
            ),
            contextlib.redirect_stdout(io.StringIO()),
            contextlib.redirect_stderr(io.StringIO()) as err,
        ):
            with self.assertRaises(SystemExit) as exited:
                cli.main(["c", "i", "-P", "dev"])
        self.assertEqual(exited.exception.code, 1)
        self.assertIn("--link-mode junction, or use -cp", err.getvalue())

        not_ready = SourceNotReadyError("missing checkout", ("alpha",))
        self.assertIn(
            "run: hgc source sync alpha",
            render_command_error(not_ready, ErrorRenderContext()),
        )
        batch_err = SourceBatchError(("alpha",), ("alpha",))
        self.assertIn(
            "hgc source sync alpha --reanchor",
            render_command_error(batch_err, ErrorRenderContext()),
        )

    def test_error_renderer_registry_precedence_and_mro_fallback(self) -> None:
        class BaseDomainError(Exception):
            pass

        class SpecificDomainError(BaseDomainError):
            pass

        renderers = ErrorRendererRegistry()
        renderers.register(BaseDomainError, lambda err, _ctx: f"base: {err}")
        renderers.register(
            SpecificDomainError,
            lambda err, ctx: (
                f"profile: {err}" if ctx.command_path[:1] == ("profile",) else None
            ),
        )
        self.assertEqual(
            renderers.render(
                SpecificDomainError("x"),
                ErrorRenderContext(command_path=("profile", "apply")),
            ),
            "profile: x",
        )
        self.assertEqual(
            renderers.render(
                SpecificDomainError("x"),
                ErrorRenderContext(command_path=("skill", "add")),
            ),
            "base: x",
        )
        self.assertEqual(renderers.render(ValueError("plain")), "plain")


class OptionalExtraIsolationTests(IsolatedConfig, unittest.TestCase):
    def _run_isolated(self, script: str, cwd: Path) -> subprocess.CompletedProcess[str]:
        result = subprocess.run(
            [sys.executable, "-c", script],
            cwd=cwd,
            env={
                **os.environ,
                "PYTHONPATH": str(PACKAGE.parent),
                "NO_COLOR": "1",
            },
            check=False,
            capture_output=True,
            text=True,
        )
        self.assertEqual(
            result.returncode,
            0,
            f"stdout:\n{result.stdout}\nstderr:\n{result.stderr}",
        )
        return result

    def test_kernel_import_loads_no_terminal_or_optional_runtime_modules(
        self,
    ) -> None:
        script = textwrap.dedent(
            """
            import sys
            import hagency_cli.kernel
            import hagency_cli.kernel.capabilities
            import hagency_cli.kernel.registry
            forbidden = {'typer', 'questionary', 'rich', 'aiohttp', 'paramiko', 'multidict'}
            loaded = {m.split('.', 1)[0] for m in sys.modules}
            assert not (forbidden & loaded), forbidden & loaded
            """
        )
        with tempfile.TemporaryDirectory() as tmp:
            self._run_isolated(script, Path(tmp))

    def test_worker_process_binds_default_provider_registry_without_cli_import(
        self,
    ) -> None:
        script = textwrap.dedent(
            """
            import sys
            from hagency_cli.model_proxy.providers import load_provider_adapter
            from hagency_cli.kernel.capabilities import SERVICE_PROVIDERS, ProviderRegistry
            from hagency_cli.kernel.services import active_services

            assert 'hagency_cli.cli' not in sys.modules
            adapter = load_provider_adapter('openai')
            assert adapter.name == 'openai'
            assert isinstance(active_services().get(SERVICE_PROVIDERS), ProviderRegistry)
            """
        )
        with tempfile.TemporaryDirectory() as tmp:
            self._run_isolated(script, Path(tmp))

    def test_cli_without_paramiko_supports_offline_commands_and_fails_closed_on_sftp(
        self,
    ) -> None:
        script = textwrap.dedent(
            f"""
            import contextlib, importlib.abc, io, os, sys

            class BlockModules(importlib.abc.MetaPathFinder):
                def find_spec(self, fullname, path=None, target=None):
                    if fullname == 'paramiko' or fullname.startswith('paramiko.'):
                        raise ModuleNotFoundError("No module named 'paramiko'", name='paramiko')
                    return None

            sys.meta_path.insert(0, BlockModules())

            from hagency_cli import cli
            out, err = io.StringIO(), io.StringIO()
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                try:
                    cli.main(['file', 'init', '--dry-run'])
                except SystemExit as exc:
                    assert exc.code == 0, err.getvalue()
            expected_path = os.path.join('.vscode', 'sftp.json')
            assert expected_path in out.getvalue(), out.getvalue()

            # Invalid CLI flag combinations still exit 2 before transport resolution.
            out, err = io.StringIO(), io.StringIO()
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                try:
                    cli.main(['file', 'sync', 'dev@host:/srv/project', '--delete'])
                except SystemExit as exc:
                    assert exc.code == 2, (exc.code, err.getvalue())

            out, err = io.StringIO(), io.StringIO()
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                try:
                    cli.main(['file', 'push', 'dev@host:/srv/project', '--dry-run'])
                except SystemExit as exc:
                    assert exc.code == 1, (exc.code, err.getvalue())
                else:
                    raise AssertionError('expected exit 1')
            assert "optional extra 'sftp'" in err.getvalue(), err.getvalue()
            assert {ALL_EXTRAS_INSTALL_HINT!r} in err.getvalue(), err.getvalue()
            """
        )
        with tempfile.TemporaryDirectory() as tmp:
            self._run_isolated(script, Path(tmp))

    def test_cli_without_aiohttp_supports_stop_and_fails_closed_on_start_and_restart(
        self,
    ) -> None:
        script = textwrap.dedent(
            f"""
            import contextlib, importlib.abc, io, sys
            from pathlib import Path
            from unittest import mock

            blocked = {{'aiohttp', 'multidict'}}
            class BlockModules(importlib.abc.MetaPathFinder):
                def find_spec(self, fullname, path=None, target=None):
                    root = fullname.split('.', 1)[0]
                    if root in blocked:
                        raise ModuleNotFoundError(f"No module named {{root!r}}", name=root)
                    return None

            sys.meta_path.insert(0, BlockModules())

            cfg = Path('model-proxy.toml')
            cfg.write_text(
                'version = 1\\ndefault_provider = "openai"\\n'
                '[providers.openai]\\nadapter = "openai"\\napi_key = "sk-test"\\n',
                encoding='utf-8',
            )

            from hagency_cli import cli
            out, err = io.StringIO(), io.StringIO()
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
                try:
                    cli.main(['service', 'model-proxy', 'stop', '--config', str(cfg)])
                except SystemExit as exc:
                    assert exc.code == 0, err.getvalue()
            assert 'model proxy is not running' in out.getvalue()

            for action in ('start', 'restart'):
                out, err = io.StringIO(), io.StringIO()
                with (
                    mock.patch('subprocess.Popen', side_effect=AssertionError('must not spawn worker')),
                    contextlib.redirect_stdout(out),
                    contextlib.redirect_stderr(err),
                ):
                    try:
                        cli.main(['service', 'model-proxy', action, '--config', str(cfg)])
                    except SystemExit as exc:
                        assert exc.code == 1, (action, exc.code, err.getvalue())
                    else:
                        raise AssertionError(f'expected exit 1 for {{action}}')
                assert "optional extra 'model-proxy'" in err.getvalue(), err.getvalue()
                assert {ALL_EXTRAS_INSTALL_HINT!r} in err.getvalue(), err.getvalue()
            """
        )
        with tempfile.TemporaryDirectory() as tmp:
            self._run_isolated(script, Path(tmp))


if __name__ == "__main__":
    unittest.main()

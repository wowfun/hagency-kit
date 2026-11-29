from __future__ import annotations

from collections.abc import Callable, Sequence
from dataclasses import replace
from importlib.metadata import entry_points
from typing import Any, cast

import typer

from hagency_cli.builtin import BUILTIN_PLUGINS
from hagency_cli.commands.shared import make_app
from hagency_cli.kernel.capabilities import SERVICE_ERRORS
from hagency_cli.kernel.contributions import SERVICE_COMMANDS, CommandSet
from hagency_cli.kernel.errors import ErrorRendererRegistry
from hagency_cli.kernel.manifest import PluginManifest, PluginOrigin
from hagency_cli.kernel.plugin import Plugin, PluginContext
from hagency_cli.kernel.registry import PluginRegistry

PLUGIN_ENTRY_POINT_GROUP = "hagency_cli.plugins"

ROOT_HELP = (
    "Manage Hagency workspaces and local services.\n\n\b\n"
    "Guides: https://github.com/wowfun/hagency-kit/tree/main/tools/hagency-cli/docs"
)


class _ExternalPluginWrapper:
    def __init__(self, plugin: Plugin) -> None:
        self._plugin = plugin
        self.manifest = (
            plugin.manifest
            if plugin.manifest.origin is PluginOrigin.EXTERNAL
            else replace(
                plugin.manifest, origin=PluginOrigin.EXTERNAL, essential=False
            )
        )

    def apply(self, ctx: PluginContext) -> None:
        self._plugin.apply(ctx)

    def dispose(self) -> None:
        dispose = getattr(self._plugin, "dispose", None)
        if dispose is not None:
            dispose()


class _BrokenEntryPointPlugin:
    def __init__(self, ep_name: str, error: Exception) -> None:
        safe_name = "".join(ch if not ch.isspace() else "_" for ch in ep_name) or "unknown"
        self.manifest = PluginManifest(
            id=f"hgc.external.{safe_name}",
            origin=PluginOrigin.EXTERNAL,
            essential=False,
        )
        self._error = error

    def apply(self, _ctx: PluginContext) -> None:
        raise self._error


def discover_external_plugins() -> tuple[Plugin, ...]:
    discovered: list[Plugin] = []
    for ep in entry_points(group=PLUGIN_ENTRY_POINT_GROUP):
        try:
            loaded = ep.load()
            candidate = loaded() if callable(loaded) and not isinstance(loaded, Plugin) else loaded
            if not isinstance(candidate, Plugin):
                raise TypeError(
                    f"entry point {ep.name!r} did not return a Plugin instance"
                )
            discovered.append(_ExternalPluginWrapper(candidate))
        except Exception as exc:
            discovered.append(_BrokenEntryPointPlugin(ep.name, exc))
    return tuple(discovered)


def build_registry(
    plugins: Sequence[Plugin] | None = None,
    *,
    include_external: bool = True,
) -> PluginRegistry:
    registry = PluginRegistry()
    registry.services.provide(SERVICE_COMMANDS, CommandSet())
    registry.services.provide(SERVICE_ERRORS, ErrorRendererRegistry())
    selected: Sequence[Plugin] = (
        (*BUILTIN_PLUGINS, *discover_external_plugins())
        if plugins is None and include_external
        else (BUILTIN_PLUGINS if plugins is None else plugins)
    )
    for plugin in selected:
        registry.register(plugin)
    registry.reconcile()
    return registry


def create_app(registry: PluginRegistry | None = None) -> typer.Typer:
    active_registry = registry if registry is not None else build_registry()
    commands = cast(
        CommandSet, active_registry.services.require(SERVICE_COMMANDS)
    )
    app = make_app(help_text=ROOT_HELP, add_completion=True)
    for item in commands:
        if isinstance(item.target, typer.Typer):
            app.add_typer(item.target, name=item.name, short_help=item.short_help)
            for alias in item.aliases:
                app.add_typer(
                    item.target, name=alias, short_help=item.alias_help
                )
        else:
            callback = cast(Callable[..., Any], item.target)
            app.command(item.name, short_help=item.short_help)(callback)
            for alias in item.aliases:
                app.command(alias, short_help=item.alias_help)(callback)
    return app

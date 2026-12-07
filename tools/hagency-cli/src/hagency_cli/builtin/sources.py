from __future__ import annotations

import shlex
from pathlib import Path
from typing import cast

from hagency_cli.commands.shared import subcommand_aliases_of
from hagency_cli.commands.source import source_app
from hagency_cli.kernel.capabilities import (
    SERVICE_ERRORS,
    SERVICE_SOURCES,
    ReferenceFinder,
)
from hagency_cli.kernel.contributions import (
    SERVICE_COMMANDS,
    CommandContribution,
    CommandSet,
)
from hagency_cli.kernel.errors import ErrorRenderContext, ErrorRendererRegistry
from hagency_cli.kernel.manifest import PluginManifest
from hagency_cli.kernel.plugin import PluginContext
from hagency_cli.kernel.registration import append_registration
from hagency_cli.workspace.config import read_toml
from hagency_cli.workspace.discovery import CONFIG_TOML
from hagency_cli.workspace.errors import (
    SourceBatchError,
    SourceNotReadyError,
)


class DefaultSourcesService:
    """Check a writable node's selections and any plugin reference guards."""

    def __init__(self) -> None:
        self._reference_finders: list[ReferenceFinder] = []

    def register_reference_finder(self, finder: ReferenceFinder) -> None:
        append_registration(self._reference_finders, finder)

    def find_references(self, config_dir: Path, source_name: str) -> list[Path]:
        pending = [config_dir]
        visited = set()
        found = []
        while pending:
            directory = pending.pop()
            identity = directory.resolve()
            if identity in visited:
                continue
            visited.add(identity)
            path = directory / CONFIG_TOML
            selections = read_toml(path).get("skill", {})
            entry = selections.get(source_name)
            if source_name in selections and not (
                isinstance(entry, dict) and entry.get("enabled") is False
            ):
                found.append(path)
            pending.extend(
                sorted(
                    (p for p in (directory / "profiles").glob("*") if p.is_dir()),
                    reverse=True,
                )
            )
        for finder in self._reference_finders:
            for item in finder(config_dir, source_name):
                if item not in found:
                    found.append(item)
        return found


def _render_source_not_ready(error: Exception, _ctx: ErrorRenderContext) -> str | None:
    typed = cast(SourceNotReadyError, error)
    return (
        str(typed) + "; run: " + shlex.join(["hgc", "source", "sync", *typed.sources])
    )


def _render_source_batch(error: Exception, _ctx: ErrorRenderContext) -> str | None:
    typed = cast(SourceBatchError, error)
    if not typed.reanchor:
        return None
    return (
        str(typed)
        + "\nTip: if these checkouts are disposable and local-only commits may be discarded, run:\n  "
        + shlex.join(["hgc", "source", "sync", *typed.reanchor, "--reanchor"])
    )


class BuiltinSourcesPlugin:
    manifest = PluginManifest(
        id="hgc.builtin.sources",
        requires=(SERVICE_COMMANDS, SERVICE_ERRORS),
        provides=(SERVICE_SOURCES,),
        essential=True,
    )

    def apply(self, ctx: PluginContext) -> None:
        ctx.provide(SERVICE_SOURCES, DefaultSourcesService())

        errors = cast(ErrorRendererRegistry, ctx.services.require(SERVICE_ERRORS))
        errors.register(SourceNotReadyError, _render_source_not_ready)
        errors.register(SourceBatchError, _render_source_batch)

        commands = cast(CommandSet, ctx.services.require(SERVICE_COMMANDS))
        commands.add(
            CommandContribution(
                "source",
                source_app,
                aliases=("s",),
                subcommand_aliases=subcommand_aliases_of(source_app),
                order=30,
            )
        )


SOURCES_PLUGIN = BuiltinSourcesPlugin()

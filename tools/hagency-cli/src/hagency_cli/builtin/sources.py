from __future__ import annotations

import shlex
from pathlib import Path
from typing import cast

from hagency_cli.commands.shared import subcommand_aliases_of
from hagency_cli.commands.source import source_app
from hagency_cli.kernel.capabilities import (
    SERVICE_ERRORS,
    SERVICE_SOURCES,
    GroupSourceResolver,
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
from hagency_cli.workspace.errors import (
    SourceBatchError,
    SourceNotReadyError,
    fail,
)


class DefaultSourcesService:
    """Sources capability with pluggable reference guards and group resolvers."""

    def __init__(self) -> None:
        self._reference_finders: list[ReferenceFinder] = []
        self._profile_resolvers: list[GroupSourceResolver] = []

    def register_reference_finder(self, finder: ReferenceFinder) -> None:
        append_registration(self._reference_finders, finder)

    def find_references(self, repo_root: Path, source_name: str) -> list[Path]:
        found: list[Path] = []
        for finder in self._reference_finders:
            for item in finder(repo_root, source_name):
                if item not in found:
                    found.append(item)
        return found

    def register_profile_sources_resolver(self, resolver: GroupSourceResolver) -> None:
        append_registration(self._profile_resolvers, resolver)

    def resolve_profile_sources(self, repo_root: Path, profile_name: str) -> list[str]:
        if not self._profile_resolvers:
            fail("profile support is not enabled")
        names: list[str] = []
        for resolver in self._profile_resolvers:
            names.extend(resolver(repo_root, profile_name))
        return names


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

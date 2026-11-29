from __future__ import annotations

import shlex
from pathlib import Path
from typing import cast

from hagency_cli.commands.profile import profile_app
from hagency_cli.commands.shared import subcommand_aliases_of
from hagency_cli.kernel.capabilities import (
    SERVICE_ERRORS,
    SERVICE_SKILLS,
    SERVICE_SOURCES,
    SERVICE_TOOLS,
    SkillsService,
    SourcesService,
)
from hagency_cli.kernel.contributions import (
    SERVICE_COMMANDS,
    CommandContribution,
    CommandSet,
)
from hagency_cli.kernel.errors import ErrorRenderContext, ErrorRendererRegistry
from hagency_cli.kernel.manifest import PluginManifest
from hagency_cli.kernel.plugin import PluginContext
from hagency_cli.workspace.errors import (
    SkillNameConflictError,
    SkillReferenceError,
    SkillSymlinkError,
)
from hagency_cli.workspace.profiles import (
    find_profile_source_references,
    profile_source_names,
    read_profile_config,
)


def _render_profile_conflict(
    error: Exception, ctx: ErrorRenderContext
) -> str | None:
    if ctx.command_path[:1] != ("profile",):
        return None
    return (
        f"{error}; rerun in an interactive terminal to choose one or "
        "narrow the profile's include selector"
    )


def _render_profile_symlink(
    error: Exception, ctx: ErrorRenderContext
) -> str | None:
    typed = cast(SkillSymlinkError, error)
    if not typed.windows or ctx.command_path != ("profile", "apply"):
        return None
    return (
        f"{typed}; on Windows, rerun PowerShell or Git Bash as Administrator, "
        "use --link-mode junction, or use -cp"
    )


def _render_profile_reference(
    error: Exception, ctx: ErrorRenderContext
) -> str | None:
    if ctx.command_path[:1] != ("profile",):
        return None
    typed = cast(SkillReferenceError, error)
    action = "add" if ctx.command_path == ("profile", "add") else "update"
    option = (
        "-RS" if ctx.params.get("remove_skill") == typed.reference else "-AS"
    )
    name = str(ctx.params.get("name", "<profile>"))
    prefix = ["hgc", "profile", action, name, option]
    return (
        typed.message
        + "\n"
        + "\n".join("  " + shlex.join([*prefix, ref]) for ref in typed.references)
    )


def _profile_sources_for_sync(repo_root: Path, profile_name: str) -> list[str]:
    return profile_source_names(read_profile_config(repo_root, profile_name))


class BuiltinProfilesPlugin:
    manifest = PluginManifest(
        id="hgc.builtin.profiles",
        requires=(
            SERVICE_COMMANDS,
            SERVICE_ERRORS,
            SERVICE_SOURCES,
            SERVICE_SKILLS,
            SERVICE_TOOLS,
        ),
        essential=True,
    )

    def apply(self, ctx: PluginContext) -> None:
        sources = cast(SourcesService, ctx.services.require(SERVICE_SOURCES))
        skills = cast(SkillsService, ctx.services.require(SERVICE_SKILLS))

        sources.register_reference_finder(find_profile_source_references)
        sources.register_profile_sources_resolver(_profile_sources_for_sync)
        skills.register_profile_loader(read_profile_config)

        errors = cast(ErrorRendererRegistry, ctx.services.require(SERVICE_ERRORS))
        errors.register(SkillNameConflictError, _render_profile_conflict)
        errors.register(SkillSymlinkError, _render_profile_symlink)
        errors.register(SkillReferenceError, _render_profile_reference)

        commands = cast(CommandSet, ctx.services.require(SERVICE_COMMANDS))
        commands.add(
            CommandContribution(
                "profile",
                profile_app,
                aliases=("p",),
                subcommand_aliases=subcommand_aliases_of(profile_app),
                order=60,
            )
        )


PROFILES_PLUGIN = BuiltinProfilesPlugin()

from __future__ import annotations

import shlex
from typing import cast

from hagency_cli.commands.shared import subcommand_aliases_of
from hagency_cli.commands.skill import skill_app
from hagency_cli.kernel.capabilities import (
    SERVICE_ERRORS,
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


def _render_skill_conflict(error: Exception, ctx: ErrorRenderContext) -> str | None:
    if ctx.command_path[:1] != ("skill",):
        return None
    if ctx.params.get("profile"):
        return (
            f"{error}; rerun in an interactive terminal to choose one or "
            "narrow the skill include selector"
        )
    return (
        f"{error}; rerun in an interactive terminal to choose one or "
        "use an exact --skill selector"
    )


def _render_skill_symlink(error: Exception, _ctx: ErrorRenderContext) -> str | None:
    typed = cast(SkillSymlinkError, error)
    if not typed.windows:
        return None
    return (
        f"{typed}; on Windows, rerun PowerShell or Git Bash as Administrator, "
        "use --link-mode junction, or use -cp"
    )


def _render_skill_reference(error: Exception, ctx: ErrorRenderContext) -> str | None:
    if ctx.command_path[:1] != ("skill",):
        return None
    typed = cast(SkillReferenceError, error)
    return (
        typed.message
        + "\n"
        + "\n".join(
            "  " + shlex.join(["hgc", "skill", "add", ref]) for ref in typed.references
        )
    )


class BuiltinSkillsPlugin:
    manifest = PluginManifest(
        id="hgc.builtin.skills",
        requires=(SERVICE_COMMANDS, SERVICE_ERRORS),
        essential=True,
    )

    def apply(self, ctx: PluginContext) -> None:
        errors = cast(ErrorRendererRegistry, ctx.services.require(SERVICE_ERRORS))
        errors.register(SkillNameConflictError, _render_skill_conflict)
        errors.register(SkillSymlinkError, _render_skill_symlink)
        errors.register(SkillReferenceError, _render_skill_reference)

        commands = cast(CommandSet, ctx.services.require(SERVICE_COMMANDS))
        commands.add(
            CommandContribution(
                "skill",
                skill_app,
                subcommand_aliases=subcommand_aliases_of(skill_app),
                order=40,
            )
        )


SKILLS_PLUGIN = BuiltinSkillsPlugin()

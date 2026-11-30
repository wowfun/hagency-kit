from __future__ import annotations

import shlex
from pathlib import Path
from typing import Any, cast

from hagency_cli.commands.shared import subcommand_aliases_of
from hagency_cli.commands.skill import skill_app
from hagency_cli.kernel.capabilities import (
    SERVICE_ERRORS,
    SERVICE_SKILLS,
    ProfileConfigLoader,
)
from hagency_cli.kernel.contributions import (
    SERVICE_COMMANDS,
    CommandContribution,
    CommandSet,
)
from hagency_cli.kernel.errors import ErrorRenderContext, ErrorRendererRegistry
from hagency_cli.kernel.manifest import PluginManifest
from hagency_cli.kernel.plugin import PluginContext
from hagency_cli.kernel.registration import record_undo
from hagency_cli.workspace.errors import (
    SkillNameConflictError,
    SkillReferenceError,
    SkillSymlinkError,
    fail,
)


class DefaultSkillsService:
    """Skills capability with pluggable profile loader hook."""

    def __init__(self) -> None:
        self._profile_loader: ProfileConfigLoader | None = None

    def register_profile_loader(self, loader: ProfileConfigLoader) -> None:
        previous = self._profile_loader
        record_undo(lambda: setattr(self, "_profile_loader", previous))
        self._profile_loader = loader

    def load_profile(self, repo_root: Path, profile_name: str) -> dict[str, Any]:
        if self._profile_loader is None:
            fail("profile support is not enabled")
        return self._profile_loader(repo_root, profile_name)


def _render_skill_conflict(error: Exception, ctx: ErrorRenderContext) -> str | None:
    if ctx.command_path[:1] != ("skill",):
        return None
    return (
        f"{error}; rerun in an interactive terminal to choose one or "
        "use an exact --skill selector"
    )


def _render_skill_symlink(error: Exception, _ctx: ErrorRenderContext) -> str | None:
    typed = cast(SkillSymlinkError, error)
    if not typed.windows:
        return None
    return f"{typed}; on Windows, rerun PowerShell or Git Bash as Administrator"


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
        provides=(SERVICE_SKILLS,),
        essential=True,
    )

    def apply(self, ctx: PluginContext) -> None:
        ctx.provide(SERVICE_SKILLS, DefaultSkillsService())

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

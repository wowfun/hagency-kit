from __future__ import annotations

from typing import cast

from hagency_cli.commands.config import config_app
from hagency_cli.commands.shared import subcommand_aliases_of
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
    SkillSymlinkError,
)


def _render_config_conflict(error: Exception, ctx: ErrorRenderContext) -> str | None:
    if ctx.command_path[:1] != ("config",):
        return None
    return (
        f"{error}; rerun in an interactive terminal to choose one or "
        "narrow the skill include selector"
    )


def _render_config_symlink(error: Exception, ctx: ErrorRenderContext) -> str | None:
    typed = cast(SkillSymlinkError, error)
    if not typed.windows or ctx.command_path != ("config", "apply"):
        return None
    return (
        f"{typed}; on Windows, rerun PowerShell or Git Bash as Administrator, "
        "use --link-mode junction, or use -cp"
    )


class BuiltinConfigPlugin:
    manifest = PluginManifest(
        id="hgc.builtin.config",
        requires=(
            SERVICE_COMMANDS,
            SERVICE_ERRORS,
        ),
        essential=True,
    )

    def apply(self, ctx: PluginContext) -> None:
        errors = cast(ErrorRendererRegistry, ctx.services.require(SERVICE_ERRORS))
        errors.register(SkillNameConflictError, _render_config_conflict)
        errors.register(SkillSymlinkError, _render_config_symlink)

        commands = cast(CommandSet, ctx.services.require(SERVICE_COMMANDS))
        commands.add(
            CommandContribution(
                "config",
                config_app,
                aliases=("c",),
                subcommand_aliases=subcommand_aliases_of(config_app),
                order=10,
            )
        )


CONFIG_PLUGIN = BuiltinConfigPlugin()

from __future__ import annotations

from collections.abc import Collection
from typing import Any, cast

from hagency_cli.commands.shared import subcommand_aliases_of
from hagency_cli.commands.tool import tool_app
from hagency_cli.kernel.capabilities import (
    SERVICE_TOOL_INSTALLERS,
    SERVICE_TOOLS,
)
from hagency_cli.kernel.contributions import (
    SERVICE_COMMANDS,
    CommandContribution,
    CommandSet,
)
from hagency_cli.kernel.manifest import PluginManifest
from hagency_cli.kernel.plugin import PluginContext
from hagency_cli.workspace.operations import tools as tools_ops
from hagency_cli.workspace.tool_catalog import effective_tools


class DefaultToolsService:
    """Tools capability shared with config apply --with-tools orchestration."""

    def effective_tools(
        self, config: dict[str, Any], *, disabled: Collection[str] = ()
    ) -> dict[str, Any]:
        return effective_tools(config, disabled=disabled)

    def install_tool(
        self,
        tool: Any,
        *,
        install_dir: str | None,
        dry_run: bool,
        progress: Any = None,
    ) -> None:
        tools_ops.manage_tool(
            tool,
            "install",
            install_dir=install_dir,
            dry_run=dry_run,
            progress=progress,
        )

    def install_tools(
        self,
        tools: dict[str, Any],
        *,
        install_dir: str | None,
        dry_run: bool,
        progress: Any = None,
    ) -> list[str]:
        return tools_ops.install_catalog_tools(
            tools,
            install_dir=install_dir,
            dry_run=dry_run,
            progress=progress,
        )


class BuiltinToolsPlugin:
    manifest = PluginManifest(
        id="hgc.builtin.tools",
        requires=(SERVICE_COMMANDS,),
        provides=(SERVICE_TOOLS, SERVICE_TOOL_INSTALLERS),
        essential=True,
    )

    def apply(self, ctx: PluginContext) -> None:
        ctx.provide(SERVICE_TOOLS, DefaultToolsService())
        ctx.provide(SERVICE_TOOL_INSTALLERS, tools_ops.build_default_tool_installers())

        commands = cast(CommandSet, ctx.services.require(SERVICE_COMMANDS))
        commands.add(
            CommandContribution(
                "tool",
                tool_app,
                subcommand_aliases=subcommand_aliases_of(tool_app),
                order=50,
            )
        )


TOOLS_PLUGIN = BuiltinToolsPlugin()

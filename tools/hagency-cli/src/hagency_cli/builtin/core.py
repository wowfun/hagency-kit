from __future__ import annotations

from typing import cast

from hagency_cli.commands.ln import ln_cli
from hagency_cli.commands.workspace import init_cli
from hagency_cli.kernel.contributions import (
    SERVICE_COMMANDS,
    CommandContribution,
    CommandSet,
)
from hagency_cli.kernel.manifest import PluginManifest
from hagency_cli.kernel.plugin import PluginContext

CONTRIBUTIONS = (
    CommandContribution(
        "init", init_cli, short_help="Initialize a Hagency workspace.", order=10
    ),
    CommandContribution(
        "ln",
        ln_cli,
        short_help="Create a link to a file or directory.",
        order=20,
    ),
)


class BuiltinCorePlugin:
    manifest = PluginManifest(
        id="hgc.builtin.core",
        requires=(SERVICE_COMMANDS,),
        essential=True,
    )

    def apply(self, ctx: PluginContext) -> None:
        commands = cast(CommandSet, ctx.services.require(SERVICE_COMMANDS))
        for item in CONTRIBUTIONS:
            commands.add(item)


CORE_PLUGIN = BuiltinCorePlugin()

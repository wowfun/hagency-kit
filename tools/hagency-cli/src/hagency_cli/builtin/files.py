from __future__ import annotations

from typing import cast

from hagency_cli.commands.file import file_app
from hagency_cli.files.cleanup import config as cleanup_config
from hagency_cli.files.sync.sftp import SFTP_EXTRA_HINT
from hagency_cli.kernel.capabilities import (
    SERVICE_CLEANUP_RULES,
    SERVICE_SYNC_TRANSPORTS,
    CleanupRulePackRegistry,
    SyncTransportRegistry,
)
from hagency_cli.kernel.contributions import (
    SERVICE_COMMANDS,
    CommandContribution,
    CommandSet,
)
from hagency_cli.kernel.manifest import PluginManifest
from hagency_cli.kernel.plugin import PluginContext


class BuiltinFilesPlugin:
    manifest = PluginManifest(
        id="hgc.builtin.files",
        requires=(SERVICE_COMMANDS,),
        provides=(SERVICE_CLEANUP_RULES, SERVICE_SYNC_TRANSPORTS),
        essential=True,
    )

    def apply(self, ctx: PluginContext) -> None:
        rule_packs = CleanupRulePackRegistry()
        rule_packs.register(
            "hgc.builtin.defaults", lambda: cleanup_config.DEFAULTS_PATH
        )
        ctx.provide(SERVICE_CLEANUP_RULES, rule_packs)

        transports = SyncTransportRegistry()
        transports.register_unavailable("sftp", SFTP_EXTRA_HINT)
        ctx.provide(SERVICE_SYNC_TRANSPORTS, transports)

        commands = cast(CommandSet, ctx.services.require(SERVICE_COMMANDS))
        commands.add(CommandContribution("file", file_app, order=70))


FILES_PLUGIN = BuiltinFilesPlugin()

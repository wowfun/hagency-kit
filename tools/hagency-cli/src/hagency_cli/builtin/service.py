from __future__ import annotations

from typing import cast

from hagency_cli.commands.service import service_app
from hagency_cli.kernel.capabilities import (
    SERVICE_MODEL_PROXY_RUNTIME,
    SERVICE_PROVIDERS,
    ModelProxyRuntimeSlot,
)
from hagency_cli.kernel.contributions import (
    SERVICE_COMMANDS,
    CommandContribution,
    CommandSet,
)
from hagency_cli.kernel.manifest import PluginManifest
from hagency_cli.kernel.plugin import PluginContext
from hagency_cli.model_proxy.daemon import MODEL_PROXY_EXTRA_HINT
from hagency_cli.model_proxy.providers import build_default_provider_registry


class BuiltinServicePlugin:
    manifest = PluginManifest(
        id="hgc.builtin.service",
        requires=(SERVICE_COMMANDS,),
        provides=(SERVICE_PROVIDERS, SERVICE_MODEL_PROXY_RUNTIME),
        essential=True,
    )

    def apply(self, ctx: PluginContext) -> None:
        ctx.provide(SERVICE_PROVIDERS, build_default_provider_registry())
        ctx.provide(
            SERVICE_MODEL_PROXY_RUNTIME,
            ModelProxyRuntimeSlot(MODEL_PROXY_EXTRA_HINT),
        )

        commands = cast(CommandSet, ctx.services.require(SERVICE_COMMANDS))
        commands.add(CommandContribution("service", service_app, order=80))


SERVICE_PLUGIN = BuiltinServicePlugin()

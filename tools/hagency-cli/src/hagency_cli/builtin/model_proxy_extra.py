from __future__ import annotations

from typing import cast

from hagency_cli.kernel.capabilities import (
    SERVICE_MODEL_PROXY_RUNTIME,
    ModelProxyRuntimeSlot,
)
from hagency_cli.kernel.manifest import PluginManifest, PluginOrigin
from hagency_cli.kernel.plugin import PluginContext
from hagency_cli.model_proxy.daemon import (
    DEFAULT_WORKER_MODULE,
    model_proxy_dependencies_available,
)


class ModelProxyExtraPlugin:
    manifest = PluginManifest(
        id="hgc.extra.model_proxy",
        origin=PluginOrigin.PYTHON_EXTRA,
        requires=(SERVICE_MODEL_PROXY_RUNTIME,),
        essential=False,
    )

    def apply(self, ctx: PluginContext) -> None:
        if model_proxy_dependencies_available():
            slot = cast(
                ModelProxyRuntimeSlot,
                ctx.services.require(SERVICE_MODEL_PROXY_RUNTIME),
            )
            slot.bind(DEFAULT_WORKER_MODULE)


MODEL_PROXY_EXTRA_PLUGIN = ModelProxyExtraPlugin()

from __future__ import annotations

import importlib.util
from typing import cast

from hagency_cli.files.sync.sftp import SFTPRemote
from hagency_cli.kernel.capabilities import (
    SERVICE_SYNC_TRANSPORTS,
    SyncTransportRegistry,
)
from hagency_cli.kernel.manifest import PluginManifest, PluginOrigin
from hagency_cli.kernel.plugin import PluginContext


def paramiko_available() -> bool:
    try:
        return importlib.util.find_spec("paramiko") is not None
    except ModuleNotFoundError:
        return False


class SftpExtraPlugin:
    manifest = PluginManifest(
        id="hgc.extra.sftp",
        origin=PluginOrigin.PYTHON_EXTRA,
        requires=(SERVICE_SYNC_TRANSPORTS,),
        essential=False,
    )

    def apply(self, ctx: PluginContext) -> None:
        if paramiko_available():
            transports = cast(
                SyncTransportRegistry,
                ctx.services.require(SERVICE_SYNC_TRANSPORTS),
            )
            transports.register("sftp", SFTPRemote)


SFTP_EXTRA_PLUGIN = SftpExtraPlugin()

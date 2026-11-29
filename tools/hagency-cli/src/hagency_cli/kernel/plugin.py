from __future__ import annotations

from dataclasses import dataclass, field
from typing import Protocol, runtime_checkable

from hagency_cli.kernel.manifest import PluginManifest
from hagency_cli.kernel.services import Services, UndeclaredService


@dataclass
class PluginContext:
    """Handed to a plugin when it is applied."""

    manifest: PluginManifest
    services: Services
    provided: list[str] = field(default_factory=list)

    def provide(self, name: str, value: object) -> None:
        if name not in self.manifest.provides:
            raise UndeclaredService(
                f"plugin {self.manifest.id} provided undeclared service: {name}"
            )
        self.services.provide(name, value)
        self.provided.append(name)


@runtime_checkable
class Plugin(Protocol):
    manifest: PluginManifest

    def apply(self, ctx: PluginContext) -> None: ...

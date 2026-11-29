from __future__ import annotations

from dataclasses import dataclass, field

from hagency_cli.kernel.manifest import (
    PLUGIN_API,
    PluginManifest,
    PluginState,
    api_compatible,
)
from hagency_cli.kernel.plugin import Plugin, PluginContext
from hagency_cli.kernel.services import Services, UndeclaredService


class EssentialPluginError(RuntimeError):
    """Raised when an enabled essential plugin fails to become active."""

    def __init__(
        self, plugin_id: str, state: PluginState, detail: str | None
    ) -> None:
        suffix = f": {detail}" if detail else ""
        super().__init__(
            f"essential plugin {plugin_id} entered state {state.value}{suffix}"
        )
        self.plugin_id = plugin_id
        self.state = state
        self.detail = detail


@dataclass
class _Entry:
    plugin: Plugin
    enabled: bool = True
    state: PluginState = PluginState.OFF
    provided: list[str] = field(default_factory=list)
    error: str | None = None


class PluginRegistry:
    """Lifecycle state machine and service reconciler for host plugins."""

    def __init__(self, services: Services | None = None) -> None:
        self.services = services if services is not None else Services()
        self._entries: dict[str, _Entry] = {}
        self._applied: list[str] = []

    def register(self, plugin: Plugin, *, enabled: bool = True) -> None:
        manifest = plugin.manifest
        if not manifest.id or any(ch.isspace() for ch in manifest.id):
            raise ValueError(f"invalid plugin id: {manifest.id!r}")
        if manifest.id in self._entries:
            raise ValueError(f"duplicate plugin id: {manifest.id}")
        if len(set(manifest.provides)) != len(manifest.provides):
            raise ValueError(
                f"plugin {manifest.id} declares duplicate provides entries"
            )
        if enabled and not api_compatible(manifest.api):
            self._entries[manifest.id] = _Entry(
                plugin,
                enabled=enabled,
                state=PluginState.FAILED,
                error=(
                    f"incompatible plugin api {manifest.api!r}; "
                    f"host api is {PLUGIN_API}"
                ),
            )
            return
        self._entries[manifest.id] = _Entry(plugin, enabled=enabled)

    def reconcile(self) -> None:
        for entry in self._entries.values():
            if entry.enabled and entry.state is PluginState.PENDING:
                entry.state = PluginState.OFF
                entry.error = None

        progressed = True
        while progressed:
            progressed = False
            for plugin_id, entry in self._entries.items():
                if not entry.enabled or entry.state is not PluginState.OFF:
                    continue
                if any(
                    not self.services.has(name)
                    for name in entry.plugin.manifest.requires
                ):
                    continue
                self._apply(plugin_id, entry)
                if entry.state is PluginState.ACTIVE:
                    progressed = True

        for entry in self._entries.values():
            if entry.enabled and entry.state is PluginState.OFF:
                missing = [
                    name
                    for name in entry.plugin.manifest.requires
                    if not self.services.has(name)
                ]
                entry.state = PluginState.PENDING
                entry.error = "missing services: " + ", ".join(missing)

        for plugin_id, entry in self._entries.items():
            if (
                entry.enabled
                and entry.plugin.manifest.essential
                and entry.state is not PluginState.ACTIVE
            ):
                raise EssentialPluginError(plugin_id, entry.state, entry.error)

    def _apply(self, plugin_id: str, entry: _Entry) -> None:
        ctx = PluginContext(manifest=entry.plugin.manifest, services=self.services)
        try:
            entry.plugin.apply(ctx)
            missing = [
                name
                for name in entry.plugin.manifest.provides
                if name not in ctx.provided
            ]
            if missing:
                raise UndeclaredService(
                    f"plugin {plugin_id} did not provide declared services: "
                    + ", ".join(missing)
                )
        except Exception as exc:
            entry.state = PluginState.FAILED
            entry.error = f"{type(exc).__name__}: {exc}"
            self.services.withdraw(tuple(ctx.provided))
            return
        entry.state = PluginState.ACTIVE
        entry.error = None
        entry.provided = list(ctx.provided)
        self._applied.append(plugin_id)

    def dispose_all(self) -> list[str]:
        errors: list[str] = []
        for plugin_id in reversed(self._applied):
            entry = self._entries[plugin_id]
            try:
                dispose = getattr(entry.plugin, "dispose", None)
                if dispose is not None:
                    dispose()
            except Exception as exc:
                errors.append(f"{plugin_id}: {type(exc).__name__}: {exc}")
            finally:
                self.services.withdraw(tuple(entry.provided))
                entry.provided.clear()
                entry.state = PluginState.DISPOSED
        self._applied.clear()
        return errors

    def statuses(
        self,
    ) -> dict[str, tuple[PluginManifest, PluginState, str | None]]:
        return {
            plugin_id: (entry.plugin.manifest, entry.state, entry.error)
            for plugin_id, entry in self._entries.items()
        }

from __future__ import annotations

from dataclasses import dataclass
from enum import Enum

# Host plugin API version. Plugins declare exact or caret-compatible versions.
PLUGIN_API = "1.0"


class PluginState(str, Enum):
    OFF = "off"
    PENDING = "pending"
    ACTIVE = "active"
    FAILED = "failed"
    DISPOSED = "disposed"


class PluginOrigin(str, Enum):
    BUILTIN = "builtin"
    PYTHON_EXTRA = "python_extra"
    EXTERNAL = "external"


@dataclass(frozen=True)
class PluginManifest:
    """Static description of a plugin and the services it uses or supplies."""

    id: str
    api: str = "^1"
    origin: PluginOrigin = PluginOrigin.BUILTIN
    requires: tuple[str, ...] = ()
    provides: tuple[str, ...] = ()
    essential: bool = False


def parse_api_version(value: str) -> tuple[int, int]:
    cleaned = value.removeprefix("^").strip()
    if not cleaned:
        raise ValueError("empty api version")
    parts = cleaned.split(".")
    if len(parts) > 2 or any(not part.isdigit() for part in parts):
        raise ValueError(f"invalid api version: {value!r}")
    major = int(parts[0])
    minor = int(parts[1]) if len(parts) == 2 else 0
    return major, minor


def api_compatible(value: str, host_api: str = PLUGIN_API) -> bool:
    try:
        plugin_major, plugin_minor = parse_api_version(value)
        host_major, host_minor = parse_api_version(host_api)
    except ValueError:
        return False
    return plugin_major == host_major and plugin_minor <= host_minor

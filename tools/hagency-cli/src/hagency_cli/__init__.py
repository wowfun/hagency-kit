from __future__ import annotations

from hagency_cli.kernel.services import (
    Services,
    register_default_services_factory,
)

__all__ = ["__version__"]

__version__ = "0.0.1rc1"


def _build_default_services() -> Services:
    from hagency_cli.app import build_registry

    return build_registry().services


register_default_services_factory(_build_default_services)

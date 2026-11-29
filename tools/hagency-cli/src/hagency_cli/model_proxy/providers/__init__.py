from __future__ import annotations

import importlib
import re

from hagency_cli.kernel.capabilities import SERVICE_PROVIDERS, ProviderRegistry
from hagency_cli.kernel.services import active_services

from .base import (
    PROTOCOL_CHAT,
    PROTOCOL_RESPONSES,
    PROTOCOLS,
    ProviderAdapter,
    ProviderAdapterError,
)

ADAPTER_NAME_RE = re.compile(r"[a-z][a-z0-9_]*\Z")


def build_default_provider_registry() -> ProviderRegistry:
    registry = ProviderRegistry()
    for adapter_name in ("openai", "openai_compatible"):
        registry.register(
            adapter_name,
            lambda n=adapter_name: getattr(
                importlib.import_module(f"{__name__}.{n}"), "ADAPTER", None
            ),
        )
    return registry


def _validate_loaded_adapter(
    name: str, adapter: object, *, from_module: bool
) -> ProviderAdapter:
    if not isinstance(adapter, ProviderAdapter):
        if from_module:
            raise ProviderAdapterError(
                f"adapter module providers/{name}.py must export ProviderAdapter as ADAPTER"
            )
        raise ProviderAdapterError(
            f"registered adapter {name} must be a ProviderAdapter"
        )
    if adapter.name != name:
        raise ProviderAdapterError(
            f"adapter module {name} exports mismatched name {adapter.name}"
        )
    adapter.validate()
    return adapter


def load_provider_adapter(name: str) -> ProviderAdapter:
    if not ADAPTER_NAME_RE.fullmatch(name):
        raise ProviderAdapterError(
            "adapter must use lowercase letters, numbers, and underscores"
        )
    providers = active_services().get(SERVICE_PROVIDERS)
    if isinstance(providers, ProviderRegistry):
        registered = providers.get(name)
        if registered is not None:
            return _validate_loaded_adapter(
                name, registered, from_module=False
            )

    module_name = f"{__name__}.{name}"
    try:
        module = importlib.import_module(module_name)
    except ModuleNotFoundError as exc:
        if exc.name == module_name:
            raise ProviderAdapterError(
                f"unknown adapter {name}; add providers/{name}.py exporting ADAPTER"
            ) from exc
        raise ProviderAdapterError(
            f"could not import adapter {name}: missing dependency {exc.name}"
        ) from exc
    except Exception as exc:
        raise ProviderAdapterError(
            f"could not import adapter {name}: {type(exc).__name__}"
        ) from exc

    return _validate_loaded_adapter(
        name, getattr(module, "ADAPTER", None), from_module=True
    )


__all__ = [
    "PROTOCOL_CHAT",
    "PROTOCOL_RESPONSES",
    "PROTOCOLS",
    "ProviderAdapter",
    "ProviderAdapterError",
    "build_default_provider_registry",
    "load_provider_adapter",
]

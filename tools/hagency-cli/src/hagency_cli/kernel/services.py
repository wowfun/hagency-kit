from __future__ import annotations

from collections.abc import Callable, Iterator
from contextlib import contextmanager, nullcontext
from contextvars import ContextVar

from hagency_cli.kernel.registration import remember_key


class ServiceError(Exception):
    """Base error for service registration and lookup."""


class MissingService(ServiceError):
    def __init__(self, name: str) -> None:
        super().__init__(f"missing service: {name}")
        self.name = name


class DuplicateService(ServiceError):
    def __init__(self, name: str) -> None:
        super().__init__(f"service already provided: {name}")
        self.name = name


class UndeclaredService(ServiceError):
    def __init__(self, message: str) -> None:
        super().__init__(message)


class Services:
    """Named services shared between the host and active plugins."""

    def __init__(self) -> None:
        self._values: dict[str, object] = {}

    def provide(self, name: str, value: object) -> None:
        if name in self._values:
            raise DuplicateService(name)
        remember_key(self._values, name)
        self._values[name] = value

    def withdraw(self, names: tuple[str, ...]) -> None:
        for name in names:
            remember_key(self._values, name)
            self._values.pop(name, None)

    def require(self, name: str) -> object:
        try:
            return self._values[name]
        except KeyError:
            raise MissingService(name) from None

    def get(self, name: str, default: object | None = None) -> object | None:
        return self._values.get(name, default)

    def has(self, name: str) -> bool:
        return name in self._values


_ACTIVE_SERVICES: Services | None = None
_SCOPED_SERVICES: ContextVar[Services | None] = ContextVar(
    "invocation_services", default=None
)
_DEFAULT_FACTORY: Callable[[], Services] | None = None


def register_default_services_factory(factory: Callable[[], Services]) -> None:
    """Register the lazy default Services builder used when none is explicitly bound."""
    global _DEFAULT_FACTORY
    _DEFAULT_FACTORY = factory


def bind_active_services(services: Services | None) -> None:
    """Bind the active host Services map read by runtime consumers."""
    global _ACTIVE_SERVICES
    _ACTIVE_SERVICES = services


def active_services() -> Services:
    """Return the bound Services map, lazily building defaults on first unbound read."""
    scoped = _SCOPED_SERVICES.get()
    if scoped is not None:
        return scoped
    global _ACTIVE_SERVICES
    if _ACTIVE_SERVICES is None:
        _ACTIVE_SERVICES = (
            _DEFAULT_FACTORY() if _DEFAULT_FACTORY is not None else Services()
        )
    return _ACTIVE_SERVICES


@contextmanager
def use_services(services: Services) -> Iterator[Services]:
    token = _SCOPED_SERVICES.set(services)
    try:
        yield services
    finally:
        _SCOPED_SERVICES.reset(token)


def use_app_services(services: Services | None):
    if services is None or _SCOPED_SERVICES.get() is not None:
        return nullcontext()
    return use_services(services)

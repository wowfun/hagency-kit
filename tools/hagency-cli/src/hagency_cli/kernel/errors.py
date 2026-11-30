from __future__ import annotations

from collections.abc import Callable, Mapping
from dataclasses import dataclass, field

from hagency_cli.kernel.registration import append_registration


@dataclass(frozen=True)
class ErrorRenderContext:
    """Invocation context supplied to registered exception renderers."""

    command_path: tuple[str, ...] = ()
    params: Mapping[str, object] = field(default_factory=dict)


ErrorRenderer = Callable[[Exception, ErrorRenderContext], str | None]


class ErrorRendererRegistry:
    """Type-dispatched exception renderers registered by active plugins."""

    def __init__(self) -> None:
        self._renderers: list[tuple[type[Exception], ErrorRenderer]] = []

    def register(self, exc_type: type[Exception], renderer: ErrorRenderer) -> None:
        append_registration(self._renderers, (exc_type, renderer))

    def render(
        self,
        error: Exception,
        context: ErrorRenderContext | None = None,
    ) -> str:
        ctx = context if context is not None else ErrorRenderContext()
        # More specific or more recently registered matching handlers run first
        # if they target a subclass in the exception MRO.
        for cls in type(error).__mro__:
            if not issubclass(cls, Exception):
                continue
            for registered_type, renderer in reversed(self._renderers):
                if registered_type is cls:
                    rendered = renderer(error, ctx)
                    if rendered is not None:
                        return rendered
        return str(error)

"""Track host registrations made during one plugin activation."""

from collections.abc import Callable, Iterator
from contextlib import contextmanager
from contextvars import ContextVar

_undos: ContextVar[list[Callable[[], None]] | None] = ContextVar(
    "registration_undos", default=None
)


@contextmanager
def track_registrations() -> Iterator[list[Callable[[], None]]]:
    actions: list[Callable[[], None]] = []
    token = _undos.set(actions)
    try:
        yield actions
    finally:
        _undos.reset(token)


def record_undo(undo: Callable[[], None]) -> None:
    actions = _undos.get()
    if actions is not None:
        actions.append(undo)


def remember_key(mapping: dict, key: object) -> None:
    actions = _undos.get()
    if actions is None:
        return
    if key in mapping:
        value = mapping[key]
        actions.append(lambda: mapping.__setitem__(key, value))
    else:
        actions.append(lambda: mapping.pop(key, None))


def append_registration(items: list, item: object) -> None:
    items.append(item)

    def remove():
        for index in range(len(items) - 1, -1, -1):
            if items[index] is item:
                del items[index]
                break

    record_undo(remove)

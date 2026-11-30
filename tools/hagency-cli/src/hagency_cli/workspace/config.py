from __future__ import annotations

import errno
import hashlib
import os
import stat
import tempfile
import tomllib
from contextlib import contextmanager
from pathlib import Path

from hagency_cli.paths import user_state_dir
from hagency_cli.workspace.errors import fail


def read_toml_document(path: Path) -> tuple[str, dict]:
    try:
        text = path.read_bytes().decode("utf-8")
        return text, tomllib.loads(text)
    except FileNotFoundError:
        fail(f"missing config: {path}")
    except (OSError, UnicodeError, tomllib.TOMLDecodeError) as exc:
        fail(f"cannot read config {path}: {exc}")


def read_toml(path: Path) -> dict:
    return read_toml_document(path)[1]


@contextmanager
def _config_lock(path: Path):
    directory = user_state_dir() / "config-locks"
    directory.mkdir(parents=True, exist_ok=True)
    identity = hashlib.sha256(os.fsencode(os.path.normcase(path))).hexdigest()
    with (directory / identity).open("a+b") as lock:
        try:
            if os.name == "nt":
                import msvcrt

                msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
            else:
                import fcntl

                fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
        except OSError as exc:
            if exc.errno in {errno.EACCES, errno.EAGAIN, errno.EDEADLK}:
                fail(f"another process is editing {path}; retry after it finishes")
            raise
        yield


def _update_document(document, previous: dict, updated: dict) -> None:
    for key in previous.keys() - updated.keys():
        del document[key]
    for key, value in updated.items():
        if (
            key in previous
            and type(previous[key]) is type(value)
            and previous[key] == value
        ):
            continue
        old = previous.get(key)
        if isinstance(old, dict) and isinstance(value, dict):
            _update_document(document[key], old, value)
        else:
            document[key] = value


def render_toml(data: dict, *, original: str | None = None) -> str:
    import tomlkit

    try:
        if original is None:
            return tomlkit.dumps(
                {
                    key: value
                    for key, value in data.items()
                    if key not in {"defaults", "source", "skill", "tool"} or value != {}
                }
            )
        previous = tomllib.loads(original)
        document = tomlkit.parse(original)
        _update_document(document, previous, data)
        return document.as_string()
    except (TypeError, ValueError, tomlkit.exceptions.TOMLKitError) as exc:
        fail(f"cannot render TOML: {exc}")


_UNCONDITIONAL = object()


def write_toml(
    path: Path, data: dict, *, original: str | None | object = _UNCONDITIONAL
) -> None:
    expected = original if isinstance(original, str) else None
    contents = render_toml(data, original=expected)
    try:
        tomllib.loads(contents)
        path = path.resolve()
        with _config_lock(path):
            if original is not _UNCONDITIONAL:
                try:
                    current = path.read_bytes()
                except FileNotFoundError:
                    current = None
                if current != (
                    expected.encode("utf-8") if expected is not None else None
                ):
                    fail(f"config changed while editing {path}; retry")
            try:
                mode = stat.S_IMODE(path.stat().st_mode)
            except FileNotFoundError:
                mode = None
            temporary = None
            try:
                with tempfile.NamedTemporaryFile(
                    dir=path.parent, prefix=f".{path.name}.hgc-", delete=False
                ) as stream:
                    temporary = Path(stream.name)
                    if mode is not None and os.name != "nt":
                        os.fchmod(stream.fileno(), mode)
                    stream.write(contents.encode("utf-8"))
                    stream.flush()
                    os.fsync(stream.fileno())
                os.replace(temporary, path)
            finally:
                if temporary is not None:
                    temporary.unlink(missing_ok=True)
    except (OSError, UnicodeError, tomllib.TOMLDecodeError) as exc:
        fail(f"cannot write config {path}: {exc}")

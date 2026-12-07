from __future__ import annotations

import difflib
import errno
import os
import stat
import tempfile
import time
import tomllib
from collections.abc import Callable
from contextlib import contextmanager
from pathlib import Path

from hagency_cli.paths import user_state_dir
from hagency_cli.workspace.errors import fail, redact_git_text

INITIAL_CONFIG = "include = []\n"


def read_toml_document(path: Path) -> tuple[str, dict]:
    try:
        text = path.read_bytes().decode("utf-8")
        return text, tomllib.loads(text)
    except FileNotFoundError:
        fail(f"missing config: {path}")
    except (OSError, UnicodeError, tomllib.TOMLDecodeError) as exc:
        fail(f"cannot read config {path}: {exc}")


def read_toml(path: Path) -> dict:
    return read_node_document(path)[1]


class NodeDocuments:
    """One command's parsed documents, including the exact text for checked writes."""

    def __init__(self):
        self._documents: dict[Path, tuple[str | None, dict]] = {}

    def document(self, path: Path) -> tuple[str | None, dict]:
        if path not in self._documents:
            self._documents[path] = read_node_document(path)
        return self._documents[path]

    def data(self, path: Path) -> dict:
        return self.document(path)[1]


def read_node_document(path: Path) -> tuple[str | None, dict]:
    if not path.exists():
        return None, {}
    text, data = read_toml_document(path)
    if unknown := data.keys() - {
        "name",
        "description",
        "include",
        "defaults",
        "source",
        "skill",
        "tool",
    }:
        fail(f"unknown config fields in {path}: {', '.join(sorted(unknown))}")
    for field in ("name", "description"):
        if field in data and not isinstance(data[field], str):
            fail(f"{field} must be a string: {path}")
    includes = data.get("include", [])
    if not isinstance(includes, list) or not all(
        isinstance(v, str) and v and "\0" not in v for v in includes
    ):
        fail(f"include must be an array of paths: {path}")
    for field in ("defaults", "source", "skill", "tool"):
        if field in data and not isinstance(data[field], dict):
            fail(f"{field} must be a table: {path}")
    return text, data


@contextmanager
def config_lock(path: Path, *, wait: bool = False, state_dir: Path | None = None):
    directory = state_dir or user_state_dir()
    directory.mkdir(parents=True, exist_ok=True)
    deadline = time.monotonic() + (2 if wait else 0)
    with (directory / "config.lock").open("a+b") as lock:
        while True:
            try:
                if os.name == "nt":
                    import msvcrt

                    msvcrt.locking(lock.fileno(), msvcrt.LK_NBLCK, 1)
                else:
                    import fcntl

                    fcntl.flock(lock.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                break
            except OSError as exc:
                if exc.errno not in {errno.EACCES, errno.EAGAIN, errno.EDEADLK}:
                    raise
                if time.monotonic() >= deadline:
                    fail(f"configuration lock is busy; retry the edit to {path}")
                time.sleep(0.025)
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
            return tomlkit.dumps(data)
        document = tomlkit.parse(original)
        previous = document.unwrap()
        prefix = ""
        if "include" in data and "include" not in previous:
            # Prepend the new top-level scalar rather than separating the
            # original first table from a comment immediately above it.
            data = dict(data)
            prefix = tomlkit.dumps({"include": data.pop("include")})
        _update_document(document, previous, data)
        return prefix + document.as_string()
    except (TypeError, ValueError, tomlkit.exceptions.TOMLKitError) as exc:
        fail(f"cannot render TOML: {exc}")


_UNCONDITIONAL = object()


def preview_config_edit(path: Path, original: str | None, updated: dict) -> str:
    rendered = render_toml(updated, original=original)
    diff = difflib.unified_diff(
        (original or "").splitlines(),
        rendered.splitlines(),
        fromfile="before",
        tofile="after",
        n=0,
        lineterm="",
    )
    changes = redact_git_text("\n".join(diff))
    return f"Would edit {path}\n{changes}" if changes else f"Unchanged: {path}"


def write_toml(
    path: Path,
    data: dict,
    *,
    original: str | None | object = _UNCONDITIONAL,
    preflight: Callable[[], None] | None = None,
) -> str:
    """Write atomically and return the committed text for subsequent checked edits."""
    contents = render_toml(
        data, original=original if isinstance(original, str) else None
    )
    write_toml_document(path, contents, original=original, preflight=preflight)
    return contents


def write_toml_document(
    path: Path,
    contents: str | None,
    *,
    original: str | bytes | None | object,
    wait: bool = False,
    state_dir: Path | None = None,
    preflight: Callable[[], None] | None = None,
) -> None:
    try:
        if contents is not None:
            tomllib.loads(contents)
        path = path.resolve()
        with config_lock(path, wait=wait, state_dir=state_dir):
            if original is not _UNCONDITIONAL:
                try:
                    current = path.read_bytes()
                except FileNotFoundError:
                    current = None
                if current != (
                    original.encode("utf-8") if isinstance(original, str) else original
                ):
                    fail(f"config changed while editing {path}; retry")
            if preflight is not None:
                preflight()
            path.parent.mkdir(parents=True, exist_ok=True)
            if contents is None:
                # Roll back the first registration in a previously absent file.
                if not isinstance(original, str):
                    fail("removing a config requires its committed text")
                path.unlink()
                return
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

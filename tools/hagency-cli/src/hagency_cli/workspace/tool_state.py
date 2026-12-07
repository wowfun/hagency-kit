"""Installation receipts and current-user command exposure."""

from __future__ import annotations

import ctypes
import errno
import getpass
import hashlib
import os
import sqlite3
import tempfile
from collections.abc import Sequence
from contextlib import ExitStack, contextmanager, nullcontext
from contextvars import ContextVar
from dataclasses import dataclass
from pathlib import Path

from hagency_cli.paths import user_state_dir
from hagency_cli.workspace.errors import fail


@dataclass(frozen=True)
class Receipt:
    name: str
    root: str
    method: str
    package: str
    path: str
    checksum: str | None

    def validation_error(self) -> str | None:
        fields = (self.name, self.root, self.method, self.package, self.path)
        if not all(isinstance(v, str) and "\0" not in v for v in fields):
            return "expected text name, root, installer, package and path"
        if not Path(self.path).is_absolute() or (
            self.root and not Path(self.root).is_absolute()
        ):
            return "expected absolute installation paths"
        if self.checksum is not None and not isinstance(self.checksum, str):
            return "expected a text checksum"
        return None


@dataclass(frozen=True)
class InvalidReceipt:
    name: str | None
    root: str | None
    reason: str


def _decode_receipt(row) -> Receipt | InvalidReceipt:
    receipt = Receipt(*row)
    reason = receipt.validation_error()
    if reason is None:
        return receipt
    return InvalidReceipt(
        receipt.name if isinstance(receipt.name, str) else None,
        receipt.root if isinstance(receipt.root, str) else None,
        reason,
    )


def _receipt_text(raw: bytes) -> str | bytes:
    try:
        return raw.decode("utf-8")
    except UnicodeDecodeError:
        # Keep a malformed TEXT cell distinguishable from a valid path. The
        # row decoder can then report it without losing the rest of the cursor.
        return raw


@contextmanager
def tool_lock(*identities: str):
    """Serialize overlapping catalog names, packages and commands across processes."""
    directory = user_state_dir() / "tools" / "locks"
    directory.mkdir(parents=True, exist_ok=True)
    with ExitStack() as files:
        for key in sorted({name.casefold() for name in identities}):
            path = directory / hashlib.sha256(key.encode()).hexdigest()
            handle = files.enter_context(path.open("a+b"))
            try:
                if os.name == "nt":
                    import msvcrt

                    handle.seek(0)
                    msvcrt.locking(handle.fileno(), msvcrt.LK_NBLCK, 1)
                else:
                    import fcntl

                    fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError as exc:
                if exc.errno in {errno.EACCES, errno.EAGAIN, errno.EDEADLK}:
                    fail(
                        f"another tool operation is running for {key}; retry after it finishes"
                    )
                raise
        yield


# Keep registry changes paired with the receipt write and notify shells only
# after releasing the SQLite writer lock.
_path_changes: ContextVar[list[tuple[str | None, int, str]] | None] = ContextVar(
    "receipt_path_changes", default=None
)


def _directory_key(directory: Path) -> str:
    return os.path.normcase(os.path.normpath(directory))


def _notify_path_changed() -> None:
    ctypes.windll.user32.SendMessageTimeoutW(
        0xFFFF, 0x001A, 0, "Environment", 2, 1000, None
    )


def _restore_path(previous: str | None, kind: int, written: str) -> None:
    import winreg

    with winreg.OpenKey(
        winreg.HKEY_CURRENT_USER,
        "Environment",
        0,
        winreg.KEY_READ | winreg.KEY_SET_VALUE,
    ) as key:
        current, current_kind = winreg.QueryValueEx(key, "Path")
        if (current, current_kind) != (written, kind):
            fail("Windows PATH changed concurrently while saving tool receipts")
        if previous is None:
            winreg.DeleteValue(key, "Path")
        else:
            winreg.SetValueEx(key, "Path", 0, kind, previous)


def _prepare_receipts(db) -> None:
    db.execute(
        "CREATE TABLE IF NOT EXISTS installs "
        "(name, root, method, package, path, checksum, directory_key TEXT, PRIMARY KEY(name, root))"
    )
    if "directory_key" not in {
        row[1] for row in db.execute("PRAGMA table_info(installs)")
    }:
        db.execute("ALTER TABLE installs ADD COLUMN directory_key TEXT")
        db.executemany(
            "UPDATE installs SET directory_key=? WHERE name=? AND root=?",
            (
                (_directory_key(Path(path).parent), name, root)
                for name, root, path in db.execute(
                    "SELECT name, root, path FROM installs"
                )
            ),
        )
    db.execute(
        "CREATE INDEX IF NOT EXISTS installs_by_directory ON installs(directory_key)"
    )
    db.execute("CREATE TABLE IF NOT EXISTS published_dirs (path TEXT PRIMARY KEY)")


@contextmanager
def receipts(write: bool):
    file = user_state_dir() / "tools" / "installs.sqlite3"
    if not write and not file.exists():
        yield None
        return
    if write:
        file.parent.mkdir(parents=True, exist_ok=True)
    db = sqlite3.connect(
        file.as_uri() + ("?mode=rwc" if write else "?mode=ro"), uri=True, timeout=60
    )
    if not write:
        db.text_factory = _receipt_text
    changes: list[tuple[str | None, int, str]] = []
    token = _path_changes.set(changes if write else None)
    try:
        if write:
            db.execute("BEGIN IMMEDIATE")
            _prepare_receipts(db)
        yield db
        if write:
            db.commit()
    except BaseException:
        for change in reversed(changes):
            _restore_path(*change)
        raise
    finally:
        _path_changes.reset(token)
        db.close()
    if changes:
        _notify_path_changed()


def list_receipts(
    db, names: str | Sequence[str] | None = None
) -> list[Receipt | InvalidReceipt]:
    # A concurrent first writer may have created the file but not committed its schema yet.
    if db is None or not db.execute("PRAGMA table_info(installs)").fetchone():
        return []
    query = "SELECT name, root, method, package, path, checksum FROM installs"
    if names is None:
        return [
            _decode_receipt(row) for row in db.execute(query + " ORDER BY name, root")
        ]
    selected = [names] if isinstance(names, str) else sorted(set(names))
    records = []
    limit = db.getlimit(sqlite3.SQLITE_LIMIT_VARIABLE_NUMBER)
    for start in range(0, len(selected), limit):
        batch = selected[start : start + limit]
        parameters = ", ".join("?" for _ in batch)
        rows = db.execute(
            f"{query} WHERE name IN ({parameters}) ORDER BY name, root", batch
        )
        records.extend(_decode_receipt(row) for row in rows)
    return records


def remember(db, receipt: Receipt) -> None:
    if reason := receipt.validation_error():
        fail(f"invalid installation receipt for {receipt.name}: {reason}")
    db.execute(
        "INSERT OR REPLACE INTO installs (name, root, method, package, path, checksum, directory_key) "
        "VALUES (:name, :root, :method, :package, :path, :checksum, :directory_key)",
        {**vars(receipt), "directory_key": _directory_key(Path(receipt.path).parent)},
    )


def publish(db, directory: Path) -> None:
    if expose_windows(directory):
        db.execute(
            "INSERT OR IGNORE INTO published_dirs (path) VALUES (?)", (str(directory),)
        )


def windows_root(dry_run: bool) -> Path:
    default = Path("D:/hagency") / getpass.getuser() / "tools"
    if default.anchor and Path(default.anchor).is_dir():
        try:
            if dry_run:
                nearest = next(p for p in (default, *default.parents) if p.exists())
                if nearest.is_dir() and os.access(nearest, os.W_OK):
                    return default
            else:
                default.mkdir(parents=True, exist_ok=True)
                with tempfile.TemporaryFile(dir=default):
                    return default
        except OSError:
            pass
    data = Path(os.environ.get("XDG_DATA_HOME", ""))
    if not data.is_absolute():
        data = Path.home() / ".local" / "share"
    return data / "hagency" / "tools"


def expose_windows(directory: Path, *, remove: bool = False) -> bool:
    import winreg

    def normalized(value: str) -> str:
        return os.path.normcase(os.path.normpath(os.path.expandvars(value.strip('"'))))

    with winreg.CreateKeyEx(
        winreg.HKEY_CURRENT_USER,
        "Environment",
        access=winreg.KEY_READ | winreg.KEY_SET_VALUE,
    ) as key:
        try:
            value, kind = winreg.QueryValueEx(key, "Path")
        except FileNotFoundError:
            value, kind = None, winreg.REG_EXPAND_SZ
        parts = value.split(";") if value else []
        remaining = [
            part for part in parts if normalized(part) != normalized(str(directory))
        ]
        if remove:
            if remaining == parts:
                return False
            parts = remaining
        else:
            if remaining != parts:
                return False
            if ";" in str(directory):
                fail(
                    f"cannot add directory containing ';' to Windows PATH: {directory}"
                )
            parts.insert(0, str(directory))
        written = ";".join(parts)
        winreg.SetValueEx(key, "Path", 0, kind, written)
    changes = _path_changes.get()
    if changes is None:
        _notify_path_changed()
    else:
        changes.append((value, kind, written))
    return True


def release_receipt(
    db, receipt: Receipt, *, forget: bool = False, occupied: bool | None = None
) -> None:
    db.execute(
        "DELETE FROM installs WHERE name=? AND root=?", (receipt.name, receipt.root)
    )
    directory = Path(receipt.path).parent
    if (
        os.name != "nt"
        or not db.execute(
            "SELECT 1 FROM published_dirs WHERE path=?", (str(directory),)
        ).fetchone()
    ):
        return
    if db.execute(
        "SELECT 1 FROM installs WHERE directory_key=? LIMIT 1",
        (_directory_key(directory),),
    ).fetchone():
        return
    if not forget:
        if occupied is None:
            occupied = _contains_windows_commands(directory)
        if occupied:
            return
        expose_windows(directory, remove=True)
    db.execute("DELETE FROM published_dirs WHERE path=?", (str(directory),))


def _contains_windows_commands(directory: Path) -> bool:
    extensions = {".exe", ".com", ".cmd", ".bat", ".ps1"}
    return directory.is_dir() and any(
        path.suffix.lower() in extensions and path.is_file()
        for path in directory.iterdir()
    )


def directory_lock(directory: Path):
    if os.name == "nt":
        return tool_lock("directory:" + _directory_key(directory))
    return nullcontext()


def release_installation(receipt: Receipt, *, forget: bool = False) -> None:
    directory = Path(receipt.path).parent
    with directory_lock(directory):
        occupied = (
            os.name == "nt" and not forget and _contains_windows_commands(directory)
        )
        with receipts(write=True) as db:
            release_receipt(db, receipt, forget=forget, occupied=occupied)

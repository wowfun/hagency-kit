from __future__ import annotations

import errno
import os
import shutil
import stat
import tempfile
from collections.abc import Iterator
from contextlib import contextmanager
from pathlib import Path, PurePosixPath
from typing import TYPE_CHECKING

from hagency_cli.files.sync.models import EntryKind, FileEntry, FileSyncError


def _remove_local_for_replace(path: Path) -> None:
    try:
        info = path.lstat()
    except FileNotFoundError:
        return
    if stat.S_ISDIR(info.st_mode):
        shutil.rmtree(path)
    else:
        path.unlink()


def _delete_local(path: Path, entry: FileEntry | None) -> None:
    try:
        if entry is not None and entry.kind is EntryKind.DIRECTORY:
            path.rmdir()
        else:
            path.unlink()
    except FileNotFoundError:
        return
    except OSError as exc:
        if (
            entry is not None
            and entry.kind is EntryKind.DIRECTORY
            and exc.errno
            in {
                errno.ENOTEMPTY,
                errno.EEXIST,
            }
        ):
            return
        raise


if TYPE_CHECKING:
    from hagency_cli.files.sync.selection import IgnoreMatcher


def is_reparse_point(info: os.stat_result) -> bool:
    return bool(
        getattr(info, "st_file_attributes", 0) & stat.FILE_ATTRIBUTE_REPARSE_POINT
    )


def require_safe_local_path(root: Path, relative: PurePosixPath) -> None:
    current = root
    for part in (None, *relative.parent.parts):
        if part is not None:
            current /= part
        try:
            info = current.lstat()
        except FileNotFoundError:
            return
        if not stat.S_ISDIR(info.st_mode) or is_reparse_point(info):
            raise FileSyncError(f"target parent is not a safe directory: {current}")


def protected_local_descendant(
    base: Path, relative: PurePosixPath, ignore: IgnoreMatcher
) -> PurePosixPath | None:
    pending = [(base, relative)]
    while pending:
        directory, prefix = pending.pop()
        info = directory.lstat()
        if not stat.S_ISDIR(info.st_mode) or is_reparse_point(info):
            return prefix
        with os.scandir(directory) as children:
            for child in children:
                path = prefix / child.name
                info = child.stat(follow_symlinks=False)
                is_directory = stat.S_ISDIR(info.st_mode)
                if ignore.matches(path, directory=is_directory):
                    return path
                if is_reparse_point(info) and not stat.S_ISLNK(info.st_mode):
                    return path
                if is_directory:
                    pending.append((Path(child.path), path))
    return None


def _target_info(target: Path) -> os.stat_result | None:
    try:
        current = target.lstat()
    except FileNotFoundError:
        return None
    if is_reparse_point(current) and not stat.S_ISLNK(current.st_mode):
        raise FileSyncError(f"target is a reparse point: {target}")
    return current


@contextmanager
def _park_local_target(target: Path) -> Iterator[Path]:
    backup_dir = Path(tempfile.mkdtemp(prefix=".hgc-backup-", dir=target.parent))
    backup = backup_dir / target.name
    try:
        target.rename(backup)
        try:
            yield backup
        except BaseException:
            try:
                if os.path.lexists(target):
                    raise FileExistsError(target)
                backup.rename(target)
            except OSError as exc:
                raise FileSyncError(
                    f"replacement failed; previous target retained at {backup}"
                ) from exc
            raise
        try:
            _remove_local_for_replace(backup)
        except OSError as exc:
            raise FileSyncError(
                f"replacement published; previous target retained at {backup}: {exc}"
            ) from exc
    finally:
        if not os.path.lexists(backup):
            backup_dir.rmdir()


def ensure_local_directory(target: Path) -> None:
    current = _target_info(target)
    if current is None:
        target.mkdir(parents=True)
    elif not stat.S_ISDIR(current.st_mode):
        with _park_local_target(target) as backup:
            _target_info(backup)
            target.mkdir()


def replace_staged_file(
    staged: Path, target: Path, relative: PurePosixPath, ignore: IgnoreMatcher
) -> None:
    current = _target_info(target)
    if current is None or not stat.S_ISDIR(current.st_mode):
        os.replace(staged, target)
        return
    with _park_local_target(target) as backup:
        protected = protected_local_descendant(backup, relative, ignore)
        if protected is not None:
            raise FileSyncError(
                f"cannot replace target directory containing an ignored or linked path: {protected}"
            )
        if os.name == "nt":
            staged.rename(target)
        else:
            os.link(staged, target, follow_symlinks=False)

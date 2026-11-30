from __future__ import annotations

import hashlib
import os
import stat
import tempfile
import zipfile
from collections.abc import Sequence
from pathlib import Path, PurePosixPath

from hagency_cli.files.sync.bundle.format import (
    _bundle_payload_path,
    _read_bundle_manifest,
    _validate_bundle_source,
    _verify_bundle_payloads,
)
from hagency_cli.files.sync.content import (
    _content_digest,
    _content_digests_equal,
    _content_sizes_may_match,
    _ContentDigest,
)
from hagency_cli.files.sync.local import (
    _delete_local,
    ensure_local_directory,
    is_reparse_point,
    protected_local_descendant,
    replace_staged_file,
    require_safe_local_path,
)
from hagency_cli.files.sync.models import (
    CONFIG_RELATIVE_PATH,
    CONTENT_CHUNK_SIZE,
    PROTECTED_CONFIG_PATTERN,
    ActionKind,
    ApplyReport,
    BundleEntry,
    BundleMode,
    EntryKind,
    FileSyncConfigError,
    FileSyncError,
    Progress,
    Snapshot,
    SyncAction,
    SyncDirection,
    SyncOptions,
)
from hagency_cli.files.sync.planning import build_sync_plan
from hagency_cli.files.sync.selection import (
    IgnoreMatcher,
    _filter_actions_for_git_paths,
    scan_local,
)


def _bundle_file_content_matches(
    digest: _ContentDigest,
    entry: BundleEntry,
    target_path: Path,
) -> bool:
    try:
        with target_path.open("rb") as target:
            target_digest = _content_digest(target)
    except Exception as exc:
        raise FileSyncError(
            f"cannot compare bundle and target content for {entry.path.as_posix()}: "
            f"{exc}"
        ) from exc
    return _content_digests_equal(digest, target_digest)


def _apply_action_message(action: SyncAction, *, dry_run: bool) -> str:
    verbs = {
        ActionKind.COPY_TO_REMOTE: "write",
        ActionKind.CREATE_REMOTE_DIRECTORY: "create directory",
        ActionKind.DELETE_REMOTE: "delete",
    }
    prefix = "would " if dry_run else ""
    return f"{prefix}{verbs[action.kind]}: {action.path.as_posix()}"


def _write_bundle_file(
    archive: zipfile.ZipFile,
    entry: BundleEntry,
    target_path: Path,
    ignore: IgnoreMatcher,
) -> None:
    try:
        current = target_path.lstat()
    except FileNotFoundError:
        current = None
    existing_mode = (
        stat.S_IMODE(current.st_mode)
        if current is not None and stat.S_ISREG(current.st_mode)
        else None
    )
    file_descriptor = -1
    temporary_path: Path | None = None
    try:
        file_descriptor, temporary_name = tempfile.mkstemp(
            prefix=f".{target_path.name}.hgc-", dir=target_path.parent
        )
        temporary_path = Path(temporary_name)
        digest = hashlib.sha256()
        size = 0
        with os.fdopen(file_descriptor, "wb") as destination:
            file_descriptor = -1
            with archive.open(_bundle_payload_path(entry.path), "r") as source:
                while True:
                    chunk = source.read(CONTENT_CHUNK_SIZE)
                    if not chunk:
                        break
                    size += len(chunk)
                    digest.update(chunk)
                    destination.write(chunk)
            destination.flush()
            os.fsync(destination.fileno())
        if size != entry.size or digest.hexdigest() != entry.sha256:
            raise FileSyncError(
                f"sync bundle changed while applying {entry.path.as_posix()}"
            )
        mode = existing_mode if existing_mode is not None else entry.mode
        if os.name != "nt":
            os.chmod(temporary_path, mode)
        os.utime(temporary_path, ns=(entry.mtime_ns, entry.mtime_ns))
        replace_staged_file(temporary_path, target_path, entry.path, ignore)
    finally:
        if file_descriptor >= 0:
            try:
                os.close(file_descriptor)
            except OSError:
                pass
        if temporary_path is not None:
            try:
                temporary_path.unlink(missing_ok=True)
            except OSError:
                pass


def _apply_bundle_action(
    archive: zipfile.ZipFile,
    action: SyncAction,
    entries: dict[PurePosixPath, BundleEntry],
    target_root: Path,
    ignore: IgnoreMatcher,
) -> None:
    target_path = target_root.joinpath(*action.path.parts)
    if action.path != PurePosixPath("."):
        require_safe_local_path(target_root, action.path)
    if action.kind is ActionKind.DELETE_REMOTE:
        _delete_local(target_path, action.existing)
        return
    if action.kind is ActionKind.CREATE_REMOTE_DIRECTORY:
        if action.path == PurePosixPath("."):
            target_root.mkdir(parents=True, exist_ok=True)
            return
        ensure_local_directory(target_path)
        return
    if action.kind is ActionKind.COPY_TO_REMOTE:
        _write_bundle_file(archive, entries[action.path], target_path, ignore)
        return
    raise FileSyncError(f"unsupported bundle action: {action.kind.value}")


def _restore_created_directory_metadata(
    actions: Sequence[SyncAction],
    entries: dict[PurePosixPath, BundleEntry],
    target_root: Path,
) -> None:
    created = [
        action.path
        for action in actions
        if action.kind is ActionKind.CREATE_REMOTE_DIRECTORY
        and action.path != PurePosixPath(".")
        and action.path in entries
    ]
    for path in sorted(
        created, key=lambda value: (-len(value.parts), value.as_posix())
    ):
        entry = entries[path]
        target_path = target_root.joinpath(*path.parts)
        if os.name != "nt":
            os.chmod(target_path, entry.mode)
        os.utime(target_path, ns=(entry.mtime_ns, entry.mtime_ns))


def apply_sync_bundle(
    bundle_path: Path,
    target_root: Path,
    *,
    delete: bool = False,
    skip_create: bool = False,
    ignore_existing: bool = False,
    update: bool = False,
    dry_run: bool = False,
    progress: Progress | None = None,
) -> ApplyReport:
    emit = progress or (lambda _message: None)
    bundle = Path(os.path.abspath(bundle_path))
    target = Path(os.path.abspath(target_root))
    if not bundle.is_file():
        raise FileSyncConfigError(f"sync bundle is not a file: {bundle}")
    if os.path.lexists(target) and (
        target.is_symlink() or not target.is_dir() or is_reparse_point(target.lstat())
    ):
        raise FileSyncConfigError(f"bundle target is not a directory: {target}")

    try:
        with zipfile.ZipFile(bundle, "r") as archive:
            manifest = _read_bundle_manifest(archive)
            entries = {entry.path: entry for entry in manifest.entries}
            protected_paths = [
                PurePosixPath(CONFIG_RELATIVE_PATH.as_posix()),
                *manifest.skipped_symlinks,
            ]
            try:
                bundle_relative = bundle.relative_to(target)
            except ValueError:
                bundle_relative = None
            else:
                if bundle_relative.parts:
                    bundle_relative_path = PurePosixPath(bundle_relative.as_posix())
                    destructive_entry = next(
                        (
                            entry
                            for entry in manifest.entries
                            if entry.path == bundle_relative_path
                            or (
                                entry.path in bundle_relative_path.parents
                                and entry.kind is not EntryKind.DIRECTORY
                            )
                        ),
                        None,
                    )
                    destructive_deletion = next(
                        (
                            path
                            for path in manifest.deletions
                            if path == bundle_relative_path
                            or path in bundle_relative_path.parents
                        ),
                        None,
                    )
                    if (
                        destructive_entry is not None
                        or destructive_deletion is not None
                    ):
                        raise FileSyncConfigError(
                            "sync bundle is inside the target at a managed path"
                        )
                    protected_paths.append(bundle_relative_path)

            patterns = (
                *manifest.ignore_patterns,
                ".git",
                PROTECTED_CONFIG_PATTERN,
            )
            ignore = IgnoreMatcher(
                patterns, tuple(dict.fromkeys(protected_paths)), protect_git=True
            )
            _validate_bundle_source(manifest, ignore)
            selected_paths = (
                frozenset({*entries, *manifest.deletions})
                if manifest.mode is BundleMode.GIT_PATCH
                else None
            )
            target_snapshot = scan_local(target, ignore, paths=selected_paths)
            source_snapshot = Snapshot(
                exists=True,
                entries={
                    path: entry.as_file_entry() for path, entry in entries.items()
                },
            )
            options = SyncOptions(
                delete=delete,
                skip_create=skip_create,
                ignore_existing=ignore_existing,
                update=update,
            )
            actions = build_sync_plan(
                SyncDirection.LOCAL_TO_REMOTE,
                source_snapshot,
                target_snapshot,
                options,
            )
            if selected_paths is not None:
                actions = _filter_actions_for_git_paths(actions, selected_paths)

            blocked = set(target_snapshot.skipped_links)
            for action in actions:
                if blocked.intersection((action.path, *action.path.parents)):
                    raise FileSyncError(
                        f"bundle target is a reparse point: {action.path}"
                    )
                if (
                    action.kind is ActionKind.COPY_TO_REMOTE
                    and action.existing is not None
                    and action.existing.kind is EntryKind.DIRECTORY
                ):
                    ignored_descendant = protected_local_descendant(
                        target.joinpath(*action.path.parts), action.path, ignore
                    )
                    if ignored_descendant is not None:
                        raise FileSyncError(
                            "cannot replace target directory containing an ignored "
                            f"path: {ignored_descendant.as_posix()}"
                        )

            comparisons = {
                action.path
                for action in actions
                if action.kind is ActionKind.COPY_TO_REMOTE
                and action.source is not None
                and action.source.kind is EntryKind.FILE
                and action.existing is not None
                and action.existing.kind is EntryKind.FILE
                and _content_sizes_may_match(action.source.size, action.existing.size)
            }
            digests = _verify_bundle_payloads(archive, manifest, comparisons)
            filtered_actions = [
                action
                for action in actions
                if action.path not in digests
                or not _bundle_file_content_matches(
                    digests[action.path],
                    entries[action.path],
                    target.joinpath(*action.path.parts),
                )
            ]
            non_deletes = [
                action
                for action in filtered_actions
                if action.kind is not ActionKind.DELETE_REMOTE
            ]
            deletes = [
                action
                for action in filtered_actions
                if action.kind is ActionKind.DELETE_REMOTE
            ]
            actions = [*non_deletes, *deletes]

            emit(f"verified bundle: {bundle}")
            emit(f"target: {target}")
            if dry_run:
                for action in actions:
                    emit(_apply_action_message(action, dry_run=True))
            else:
                for action in actions:
                    emit(_apply_action_message(action, dry_run=False))
                    _apply_bundle_action(archive, action, entries, target, ignore)
                _restore_created_directory_metadata(actions, entries, target)
    except (FileSyncConfigError, FileSyncError):
        raise
    except (OSError, zipfile.BadZipFile) as exc:
        raise FileSyncError(f"cannot apply sync bundle {bundle}: {exc}") from exc

    emit(f"bundle {'plan' if dry_run else 'applied'}: {len(actions)} planned action(s)")
    return ApplyReport(
        bundle_path=bundle,
        target_root=target,
        manifest=manifest,
        actions=tuple(actions),
        dry_run=dry_run,
    )

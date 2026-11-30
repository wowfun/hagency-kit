from __future__ import annotations

from collections.abc import Sequence
from pathlib import Path, PurePosixPath

from hagency_cli.files.sync.config import build_temporary_sftp_config, load_sftp_config
from hagency_cli.files.sync.content import (
    _compares_regular_files,
    _remove_equivalent_file_actions,
)
from hagency_cli.files.sync.local import protected_local_descendant
from hagency_cli.files.sync.models import (
    ActionKind,
    EntryKind,
    FileSyncConfigError,
    FileSyncError,
    FileSyncUsageError,
    Progress,
    RemoteFactory,
    RemoteFileSystem,
    SyncAction,
    SyncDirection,
    SyncOptions,
    SyncReport,
)
from hagency_cli.files.sync.planning import build_sync_plan, format_action
from hagency_cli.files.sync.selection import (
    IgnoreMatcher,
    _filter_actions_for_git_paths,
    git_changed_paths,
    scan_local,
)
from hagency_cli.kernel.capabilities import (
    SERVICE_SYNC_TRANSPORTS,
    CapabilityUnavailableError,
    SyncTransportRegistry,
)
from hagency_cli.kernel.services import active_services


def _resolve_sftp_transport() -> RemoteFactory:
    transports = active_services().get(SERVICE_SYNC_TRANSPORTS)
    if not isinstance(transports, SyncTransportRegistry):
        raise FileSyncConfigError("sync transport 'sftp' is not available")
    try:
        return transports.resolve("sftp")
    except CapabilityUnavailableError as exc:
        raise FileSyncConfigError(str(exc)) from exc


class _UnfilteredMatcher(IgnoreMatcher):
    def matches(self, path: PurePosixPath, *, directory: bool) -> bool:
        return False


def _check_replacements(
    actions: list[SyncAction],
    remote: RemoteFileSystem,
    local_root: Path,
    ignore: IgnoreMatcher,
    skipped_links: tuple[PurePosixPath, ...],
) -> None:
    blocked = set(skipped_links)
    inspect_remote = getattr(remote, "protected_descendant", None)
    unfiltered = None
    for action in actions:
        if blocked.intersection((action.path, *action.path.parents)):
            raise FileSyncError(f"local sync path is a reparse point: {action.path}")
        if not (
            action.kind in {ActionKind.COPY_TO_LOCAL, ActionKind.COPY_TO_REMOTE}
            and action.existing is not None
            and action.existing.kind is EntryKind.DIRECTORY
        ):
            continue
        if action.kind is ActionKind.COPY_TO_LOCAL:
            protected = protected_local_descendant(
                local_root.joinpath(*action.path.parts), action.path, ignore
            )
        elif inspect_remote is not None:
            protected = inspect_remote(action.path, ignore)
        else:
            if unfiltered is None:
                unfiltered = remote.snapshot(_UnfilteredMatcher(()))
            if action.path not in unfiltered.entries:
                raise FileSyncError(
                    f"cannot inspect remote directory before replacement: {action.path}"
                )
            protected = next(
                (
                    path
                    for path, entry in unfiltered.entries.items()
                    if action.path in path.parents
                    and ignore.matches(
                        path, directory=entry.kind is EntryKind.DIRECTORY
                    )
                ),
                None,
            )
        if protected is not None:
            raise FileSyncError(
                f"cannot replace target directory containing an ignored or linked path: {protected}"
            )


def sync_workspace_files(
    workspace_root: Path,
    direction: SyncDirection,
    *,
    profile: str | None = None,
    remote_endpoint: str | None = None,
    port: int | None = None,
    identity: Path | None = None,
    exclude: Sequence[str] = (),
    delete: bool = False,
    skip_create: bool = False,
    ignore_existing: bool = False,
    update: bool = False,
    git_changed: bool = False,
    dry_run: bool = False,
    progress: Progress | None = None,
    remote_factory: RemoteFactory | None = None,
) -> SyncReport:
    emit = progress or (lambda _message: None)
    if git_changed and direction is not SyncDirection.LOCAL_TO_REMOTE:
        raise FileSyncUsageError("--git-changed is only supported for uploads")
    temporary_options_used = [
        option
        for option, used in (
            ("--port", port is not None),
            ("--identity", identity is not None),
            ("--exclude", bool(exclude)),
            ("--delete", delete),
            ("--skip-create", skip_create),
            ("--ignore-existing", ignore_existing),
            ("--update", update),
        )
        if used
    ]
    if remote_endpoint is None:
        if temporary_options_used:
            raise FileSyncUsageError(
                f"temporary-only options {', '.join(temporary_options_used)} "
                "require a remote endpoint (REMOTE). In config mode, set the "
                "corresponding fields in .vscode/sftp.json instead."
            )
    else:
        if profile is not None:
            raise FileSyncUsageError(
                "remote endpoint and --profile are mutually exclusive"
            )
        if direction is SyncDirection.BOTH and (delete or update):
            raise FileSyncUsageError(
                "--delete and --update are not supported for bidirectional sync"
            )
    if remote_factory is None:
        remote_factory = _resolve_sftp_transport()
    if remote_endpoint is None:
        config = load_sftp_config(workspace_root, profile)
    else:
        config = build_temporary_sftp_config(
            workspace_root,
            remote_endpoint,
            port=port,
            identity=identity,
            exclude=exclude,
            sync_options=SyncOptions(
                delete=delete,
                skip_create=skip_create,
                ignore_existing=ignore_existing,
                update=update,
            ),
        )
    ignore = IgnoreMatcher(
        config.ignore_patterns,
        config.protected_paths,
        protect_git=True,
    )
    emit(f"config: {config.source}")
    if config.config_path is not None:
        emit(f"profile: {config.selection}")
    emit(f"mapping: {config.local_root} <-> {config.endpoint}")

    changed_paths: frozenset[PurePosixPath] | None = None
    if git_changed:
        emit("detecting Git changes...")
        changed_paths = git_changed_paths(config.local_root)
        emit(f"Git changes: {len(changed_paths)} path(s)")
        if not changed_paths:
            return SyncReport(
                config=config,
                direction=direction,
                actions=(),
                dry_run=dry_run,
            )

    emit("scanning local and remote files...")

    local = scan_local(config.local_root, ignore, paths=changed_paths)
    try:
        with remote_factory(config) as remote:
            remote_snapshot = (
                remote.snapshot(ignore, paths=changed_paths)
                if changed_paths is not None
                else remote.snapshot(ignore)
            )
            actions = build_sync_plan(
                direction, local, remote_snapshot, config.sync_options
            )
            if changed_paths is not None:
                actions = _filter_actions_for_git_paths(actions, changed_paths)
            _check_replacements(
                actions, remote, config.local_root, ignore, local.skipped_links
            )
            compare_pull = (
                None if dry_run else getattr(remote, "apply_compared_pull", None)
            )
            if any(_compares_regular_files(action) for action in actions):
                emit("comparing changed file contents...")
                actions = _remove_equivalent_file_actions(
                    actions,
                    remote,
                    config.local_root,
                    defer_pulls=compare_pull is not None,
                )
            if not dry_run:
                # Deletes operate on already-scanned roots; only copy/create actions
                # require creating a missing destination root.
                writes_local = any(
                    action.kind
                    in {
                        ActionKind.COPY_TO_LOCAL,
                        ActionKind.CREATE_LOCAL_DIRECTORY,
                    }
                    for action in actions
                )
                writes_remote = any(
                    action.kind
                    in {
                        ActionKind.COPY_TO_REMOTE,
                        ActionKind.CREATE_REMOTE_DIRECTORY,
                    }
                    for action in actions
                )
                if writes_local:
                    config.local_root.mkdir(parents=True, exist_ok=True)
                if writes_remote:
                    remote.ensure_root()
                executed = []
                for action in actions:
                    message = format_action(action, dry_run=False)
                    if (
                        compare_pull is not None
                        and action.kind is ActionKind.COPY_TO_LOCAL
                        and _compares_regular_files(action)
                    ):
                        if compare_pull(
                            action, config.local_root, lambda _path: emit(message)
                        ):
                            executed.append(action)
                    else:
                        emit(message)
                        remote.apply(action, config.local_root)
                        executed.append(action)
                actions = executed
            else:
                for action in actions:
                    emit(format_action(action, dry_run=True))
    except (FileSyncConfigError, FileSyncError):
        raise
    except Exception as exc:
        raise FileSyncError(f"file sync failed after partial progress: {exc}") from exc

    return SyncReport(
        config=config,
        direction=direction,
        actions=tuple(actions),
        dry_run=dry_run,
    )

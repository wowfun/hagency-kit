from __future__ import annotations

import os
import subprocess
from pathlib import Path

from hagency_cli.kernel.capabilities import SERVICE_SOURCES, SourcesService
from hagency_cli.kernel.services import active_services
from hagency_cli.paths import expand_path
from hagency_cli.workspace.config import (
    NodeDocuments,
    read_node_document,
    preview_config_edit,
    write_toml,
    write_toml_document,
)
from hagency_cli.workspace.context import effective_config, merge_nodes
from hagency_cli.workspace.discovery import resolve_config_stack, resolve_writable_node
from hagency_cli.workspace.errors import (
    SourceBatchError,
    WorkspaceError,
    display_remote_url,
    fail,
    format_called_process_error,
)
from hagency_cli.workspace.events import Progress, emit_event
from hagency_cli.workspace.sources import (
    Source,
    SourceCannotFastForwardError,
    SourceSyncError,
    add_source_entry,
    build_source_entry,
    checkout_has_remote,
    default_sync_depth,
    remove_source_entry,
    require_source_path,
    resolve_source_add_args,
    resolve_source_id,
    select_sources,
    sync_source,
)


def _require_sources_service() -> SourcesService:
    service = active_services().get(SERVICE_SOURCES)
    if not isinstance(service, SourcesService):
        fail("source support is not enabled")
    return service


def parse_source_slice(value: str, total: int) -> list[int]:
    def parse_index(raw: str, label: str) -> int:
        try:
            parsed = int(raw)
        except ValueError:
            fail(f"invalid source slice {value!r}: {label} must be a positive integer")
        if parsed <= 0:
            fail(f"invalid source slice {value!r}: {label} must be a positive integer")
        return parsed

    indexes: set[int] = set()
    for term in value.split(","):
        if not term:
            fail(f"invalid source slice: {value}")
        if ":" in term:
            parts = term.split(":")
            if len(parts) != 2 or (not parts[0] and not parts[1]):
                fail(f"invalid source slice: {value}")
            start = 1 if not parts[0] else parse_index(parts[0], "start")
            end = total if not parts[1] else parse_index(parts[1], "end")
        else:
            start = parse_index(term, "index")
            end = start

        if start > end:
            fail(f"invalid source slice {value!r}: start must be <= end")
        if start > total or end > total:
            fail(f"invalid source slice {value!r}: selected source count is {total}")
        indexes.update(range(start, end + 1))
    return sorted(indexes)


def source_slice_entries(
    selected: list[Source], value: str | None
) -> list[tuple[int, Source]]:
    total = len(selected)
    if value is None:
        indexes = set(range(1, total + 1))
    else:
        indexes = set(parse_source_slice(value, total))
    return [
        (index, source)
        for index, source in enumerate(selected, start=1)
        if index in indexes
    ]


def sync_sources_with_progress(
    entries: list[tuple[int, Source]],
    *,
    total: int,
    dry_run: bool,
    depth: int | None,
    reanchor: bool = False,
    progress: Progress | None = None,
) -> tuple[Source, ...]:
    failures: list[str] = []
    reanchor_candidates: list[str] = []
    for index, source in entries:
        emit_event(progress, f"sync source [{index}/{total}] {source.name}")
        try:
            sync_source(
                source,
                dry_run=dry_run,
                depth=depth,
                reanchor=reanchor,
                progress=progress,
            )
        except SourceCannotFastForwardError as exc:
            failures.append(source.name)
            reanchor_candidates.append(source.name)
            emit_event(
                progress, f"Error: source {source.name} failed: {exc}", severity="error"
            )
        except (SourceSyncError, WorkspaceError, OSError) as exc:
            failures.append(source.name)
            emit_event(
                progress, f"Error: source {source.name} failed: {exc}", severity="error"
            )
        except subprocess.CalledProcessError as exc:
            failures.append(source.name)
            emit_event(
                progress,
                f"Error: source {source.name} failed: {format_called_process_error(exc)}",
                severity="error",
            )

    if failures:
        raise SourceBatchError(tuple(failures), tuple(reanchor_candidates))
    return tuple(source for _, source in entries)


def sync_selected_sources(
    *,
    names: list[str],
    profile_name: str | None,
    depth: int | None,
    source_slice: str | None,
    config_value: str | None = None,
    global_scope: bool = False,
    reanchor: bool,
    root_value: str | None,
    checkout_dir: str | None,
    dry_run: bool,
    progress: Progress | None = None,
) -> tuple[Source, ...]:
    config = effective_config(
        root_value=root_value,
        config_value=config_value,
        global_scope=global_scope,
        profile_name=profile_name,
        progress=progress,
    )
    registry = config.data
    sources = config.sources(checkout_dir)
    sync_depth = depth if depth is not None else default_sync_depth(registry)

    selected_names = [resolve_source_id(name, sources) for name in names]
    if profile_name:
        selected_names.extend(registry["skill"])

    selected = (
        select_sources(sources, selected_names)
        if selected_names or profile_name is not None
        else list(sources.values())
    )
    total = len(selected)
    return sync_sources_with_progress(
        source_slice_entries(selected, source_slice),
        total=total,
        dry_run=dry_run,
        depth=sync_depth,
        reanchor=reanchor,
        progress=progress,
    )


def apply_source_registration(
    source: Source,
    *,
    config_path: Path,
    original: str | None,
    new_registry: dict | None,
    sync: bool,
    depth: int | None,
    dry_run: bool,
    progress: Progress | None,
) -> None:
    """Publish the proposed registry and optionally sync, rolling back an empty first fetch."""
    committed = None

    def register() -> None:
        nonlocal committed
        if new_registry is not None and not dry_run:
            committed = write_toml(config_path, new_registry, original=original)

    if not sync or source.remote is None:
        if sync:
            require_source_path(source)
        elif (
            source.remote
            and os.path.lexists(source.path)
            and not checkout_has_remote(source.path, source.remote)
        ):
            fail(
                f"checkout at {source.path} has no matching remote {source.remote.name}"
            )
        register()
        return

    try:
        sync_source(
            source,
            depth=depth,
            dry_run=dry_run,
            progress=progress,
            on_ready=register if new_registry is not None and not dry_run else None,
        )
    except SourceCannotFastForwardError as exc:
        emit_event(
            progress, f"Error: source {source.name} failed: {exc}", severity="error"
        )
        raise SourceBatchError((source.name,), (source.name,)) from exc
    except (
        OSError,
        SourceSyncError,
        WorkspaceError,
        subprocess.SubprocessError,
    ) as exc:
        detail = (
            format_called_process_error(exc)
            if isinstance(exc, subprocess.CalledProcessError)
            else str(exc)
        )
        if new_registry is not None and committed is None:
            raise WorkspaceError(detail) from exc
        outcome = "source registration and any checkout are retained"
        if committed is not None and not os.path.lexists(source.path):
            try:
                write_toml_document(config_path, original, original=committed)
            except WorkspaceError as rollback_error:
                outcome = f"new registration could not be rolled back: {rollback_error}"
            else:
                outcome = "new registration rolled back"
        raise WorkspaceError(
            f"could not obtain source {source.name}: {detail}; {outcome}"
        ) from exc


def add_source(
    *,
    source_value: str,
    checkout_dir: str | None = None,
    name_value: str | None,
    url_value: str | None,
    path_value: str | None,
    ref_value: str | None,
    remote_name: str | None,
    sync: bool,
    root_value: str | None,
    config_value: str | None = None,
    profile_name: str | None = None,
    global_scope: bool = False,
    dry_run: bool,
    progress: Progress | None = None,
) -> str:
    scope = dict(
        root_value=root_value,
        config_value=config_value,
        global_scope=global_scope,
        profile_name=profile_name,
    )
    node = resolve_writable_node(Path.cwd(), create_profile=True, **scope)
    config_path = node.path
    documents = NodeDocuments()
    original, registry = documents.document(config_path)
    name, url = resolve_source_add_args(source_value, name=name_value, url=url_value)
    source_name, entry = build_source_entry(
        name=name,
        url=url,
        path=path_value,
        ref=ref_value,
        remote_name=remote_name,
    )
    if checkout_dir is not None:
        if not url or path_value is not None:
            fail("--checkout-dir requires a Git URL and cannot be combined with --path")
        entry["path"] = str(expand_path(checkout_dir, node.anchor_root) / source_name)
    add_source_entry(registry, source_name, entry)
    invalid: dict[str, str] = {}
    layers = resolve_config_stack(
        Path.cwd(),
        root_value=root_value,
        config_value=config_value,
        global_only=global_scope,
        writable_profile=node,
        read_layer=documents.data,
        profile_name=profile_name,
    )
    config = merge_nodes(layers, documents.data, progress=progress)
    sources = config.sources(invalid=invalid)
    if source_name in invalid:
        fail(invalid[source_name])
    source = sources[source_name]
    if dry_run:
        if url:
            entry = {**entry, "remote": {**entry["remote"], "url": display_remote_url(url)}}
        emit_event(progress, "Would add source:")
        emit_event(progress, preview_config_edit(config_path, None, {"source": {source_name: entry}}))
    if sync:
        emit_event(progress, f"sync source [1/1] {source_name}")
    apply_source_registration(
        source,
        config_path=config_path,
        original=original,
        new_registry=registry,
        sync=sync,
        dry_run=dry_run,
        depth=default_sync_depth(config.data),
        progress=progress,
    )
    if not dry_run:
        emit_event(progress, f"added source: {source_name}")
    return source_name


def remove_source(
    *,
    name: str,
    force: bool,
    root_value: str | None,
    config_value: str | None = None,
    profile_name: str | None = None,
    global_scope: bool = False,
    dry_run: bool,
    progress: Progress | None = None,
) -> str:
    scope = dict(
        root_value=root_value,
        config_value=config_value,
        global_scope=global_scope,
        profile_name=profile_name,
    )
    node = resolve_writable_node(Path.cwd(), **scope)
    config_path = node.path
    original, registry = read_node_document(config_path)
    declared = registry.get("source", {})
    if isinstance(declared, dict) and "/" not in name and name not in declared:
        effective = effective_config(**scope)
        name = resolve_source_id(
            name, effective.data["source"].keys() | declared.keys()
        )
    remove_source_entry(registry, name)

    check_source_references(node.config_dir, name, force=force, allow_force=True)

    if dry_run:
        emit_event(progress, f"Would remove source: {name}")
        return name

    write_toml(config_path, registry, original=original)
    emit_event(progress, f"removed source: {name}")
    return name


def check_source_references(
    directory: Path, name: str, *, force: bool = False, allow_force: bool = False
) -> None:
    references = _require_sources_service().find_references(directory, name)
    if references and not force:
        refs = ", ".join(str(path.relative_to(directory)) for path in references)
        extra = "; pass --force to remove only the config entry" if allow_force else ""
        fail(f"source {name} is referenced by {refs}{extra}")

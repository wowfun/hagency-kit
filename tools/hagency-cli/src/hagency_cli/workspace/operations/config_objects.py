from __future__ import annotations

import os
import shutil
import tempfile
from copy import deepcopy
from pathlib import Path, PureWindowsPath

from hagency_cli.workspace.config import (
    INITIAL_CONFIG,
    NodeDocuments,
    config_lock,
    preview_config_edit,
    write_toml,
)
from hagency_cli.workspace.context import merge_nodes
from hagency_cli.workspace.discovery import (
    CONFIG_TOML,
    resolve_config_stack,
    resolve_writable_node,
)
from hagency_cli.workspace.errors import SkillReferenceError, WorkspaceError, fail
from hagency_cli.workspace.operations.sources import check_source_references
from hagency_cli.workspace.selection_edits import SelectionRules
from hagency_cli.workspace.selections import require_string_list
from hagency_cli.workspace.skills import (
    fail_unknown_skill,
    skill_name_selectors,
    skill_scans,
)
from hagency_cli.workspace.source_inputs import (
    SkillInput,
    parse_github_skill_directory,
    resolve_remote_input,
)
from hagency_cli.workspace.sources import (
    add_source_entry,
    configured_checkout_dir,
    resolve_source_id,
)


def _skill_references(objects, config, node, updated, *, remove, checkout_dir):
    """Prepare every URL registration before resolving shorthand across the batch."""
    urls = (
        {}
        if remove
        else {
            value: directory
            for value in objects
            if (directory := parse_github_skill_directory(value)) is not None
        }
    )
    if not urls:
        return [(value, False) for value in objects]
    registry = {**config.data, "source": dict(config.data["source"])}
    sources = config.sources(checkout_dir, invalid={})
    fallback = not configured_checkout_dir(
        registry["defaults"], checkout_override=checkout_dir, windows=os.name == "nt"
    )
    references = []
    for value in objects:
        directory = urls.get(value)
        if directory is None:
            references.append((value, False))
            continue
        selection = resolve_remote_input(
            SkillInput("url", directory.url, directory=directory),
            source_name=None,
            ref=None,
            sources=sources,
            registry=registry,
            root=node.anchor_root,
            checkout_dir=".references" if fallback else checkout_dir,
            offline=True,
            progress=None,
        )
        name = selection.source.name
        if selection.new_entry is not None:
            entry = selection.new_entry
            if fallback:
                entry = {**entry, "path": f".references/{name}"}
            add_source_entry(updated, name, entry)
            add_source_entry(registry, name, entry)
            sources[name] = selection.source
        references.append((f"{name}:{selection.directory.selector}", True))
    return references


def _infer_skill_reference(value, sources, scans, selected, *, remove) -> str:
    """Expand a bare skill name to the unique SOURCE:selector it denotes."""
    candidates: dict[str, set[str]] = {}
    for name, selector in skill_name_selectors(value, scans):
        candidates.setdefault(name, set()).add(selector)
    if remove:
        # Stored selectors still identify skills whose checkout is missing or stale.
        for name, entry in selected.items():
            include = require_string_list(
                entry.get("include", []), field="include", source_name=name
            )
            if stored := {s for s in include if s.rsplit("/", 1)[-1] == value}:
                candidates.setdefault(name, set()).update(stored)
        current = {}
        for name, group in candidates.items():
            rules = SelectionRules(name, scans.get(name))
            if chosen := {s for s in group if rules.selects(selected.get(name), s)}:
                current[name] = chosen
        candidates = current or candidates
    references = sorted(
        f"{name}:{s}" for name, group in candidates.items() for s in group
    )
    if not references:
        fail_unknown_skill(value, sources, scans)
    if len(references) > 1:
        raise SkillReferenceError(value, tuple(references))
    return references[0]


def edit_selections_or_remove_source(
    objects: list[str],
    *,
    section: str,
    remove: bool,
    profile_name: str | None,
    root_value=None,
    config_value=None,
    global_scope=False,
    dry_run=False,
    checkout_dir=None,
) -> str:
    cwd = Path.cwd()
    node = resolve_writable_node(
        cwd,
        root_value=root_value,
        config_value=config_value,
        global_scope=global_scope,
        profile_name=profile_name,
        create_profile=True,
    )
    scope = {
        "root_value": root_value,
        "config_value": config_value,
        "global_only": global_scope,
        "profile_name": profile_name,
        "writable_profile": node,
    }
    documents = NodeDocuments()
    nodes = resolve_config_stack(cwd, read_layer=documents.data, **scope)
    config = merge_nodes(nodes, documents.data)
    original, raw = documents.document(node.path)
    updated = deepcopy(raw)

    def without_local(path):
        data = documents.data(path)
        return {**data, section: {}} if path == node.path else data

    inherited = merge_nodes(nodes, without_local).data[section]
    table = updated.setdefault(section, {})
    if section == "source":
        name = resolve_source_id(
            objects[0], config.data["source"].keys() | table.keys()
        )
        if name not in config.data["source"] and name not in table:
            fail(f"unknown source: {name}")
        if name in config.data["skill"]:
            fail(f"source {name} is referenced by {config.origins['skill', name].path}")
        check_source_references(node.config_dir, name)
        if name in inherited:
            table[name] = {"enabled": False}
        else:
            table.pop(name)
        affected_skills = (name,)
    else:
        references = _skill_references(
            objects, config, node, updated, remove=remove, checkout_dir=checkout_dir
        )
        if updated.get("source") != raw.get("source"):
            config = merge_nodes(
                nodes, lambda p: updated if p == node.path else documents.data(p)
            )
        invalid = {}
        sources = config.sources(checkout_dir, invalid=invalid)
        scans = skill_scans(sources)
        selected = dict(config.data["skill"])
        ids = sources.keys() | invalid.keys()
        if remove:
            ids |= selected.keys()
        rules = {}
        for reference, exact_url in references:
            if reference and not any(c in reference for c in ":/\\"):
                # Infer from the pre-batch state so batch order never matters.
                reference = _infer_skill_reference(
                    reference, sources, scans, config.data["skill"], remove=remove
                )
            short, sep, selector = reference.partition(":")
            if not short or not sep or not selector:
                fail(f"expected SOURCE:selector or a skill name, got {reference!r}")
            name = resolve_source_id(short, ids)
            if name not in ids or (not remove and name not in sources):
                fail(invalid.get(name, f"unknown source: {name}"))
            if name not in rules:
                rules[name] = SelectionRules(name, scans.get(name))
            selected[name] = rules[name].change(
                selected.get(name), selector, remove=remove, exact_url=exact_url
            )
        for name in rules:
            entry = selected[name]
            if entry == config.data["skill"].get(name):
                continue
            if entry is not None:
                table[name] = entry
            elif name in inherited:
                table[name] = {"enabled": False}
            else:
                table.pop(name, None)
        affected_skills = tuple(rules)

    if not table and section not in raw:
        del updated[section]
    if updated == raw:
        return f"Unchanged: {node.path}"
    if dry_run:
        return preview_config_edit(node.path, original, updated)

    def recheck():
        fresh = NodeDocuments()

        def inputs(layer):
            # Source IDs/paths affect resolution (including short names).
            # Only the touched skill rules are copied or masked by this edit.
            return (
                layer.get("name"),
                layer.get("defaults"),
                layer.get("source"),
                tuple(layer.get("skill", {}).get(key) for key in affected_skills),
            )

        if resolve_config_stack(cwd, read_layer=fresh.data, **scope) != nodes or any(
            inputs(fresh.data(n.path)) != inputs(documents.data(n.path)) for n in nodes
        ):
            fail(f"configuration layers changed while editing {node.path}; retry")
        if section == "source":
            check_source_references(node.config_dir, name)

    write_toml(node.path, updated, original=original, preflight=recheck)
    return str(node.path)


def edit_profile(
    name: str, *, remove: bool, force: bool, dry_run: bool, **scope
) -> str:
    base = resolve_writable_node(Path.cwd(), **scope)
    if base.kind == "profile":
        fail("select a base configuration node to manage profiles")
    if os.name == "nt":
        reserved = (
            os.path.isreserved(name)
            if hasattr(os.path, "isreserved")
            else PureWindowsPath(name).is_reserved()
        )
        if reserved or name.endswith((" ", ".")):
            fail(f"unsafe profile name: {name!r}")
    node = base.profile(name)
    directory = base.config_dir / "profiles" / name

    def check_target():
        if directory.resolve() != directory:
            fail(f"unsafe or redirected profile directory: {directory}")
        if not remove:
            if os.path.lexists(directory):
                fail(f"profile already exists: {directory}")
            return []
        if not directory.is_dir():
            fail(f"unknown profile in this node: {directory}")
        return sorted(
            p.name
            for p in directory.iterdir()
            if p.name != CONFIG_TOML or not p.is_file() or p.is_symlink()
        )

    try:
        extras = check_target()
        if dry_run:
            if remove:
                extra = f" (requires --force: {', '.join(extras)})" if extras else ""
                return f"Would remove profile directory {directory}{extra}"
            return preview_config_edit(node.path, None, {"include": []})
        with config_lock(node.path):
            extras = check_target()
            if not remove:
                directory.parent.mkdir(parents=True, exist_ok=True)
                # Stage outside profiles/ so readers never discover a partial profile.
                with tempfile.TemporaryDirectory(
                    prefix=".hgc-profile-", dir=base.config_dir
                ) as staging:
                    new = Path(staging) / "profile"
                    new.mkdir()
                    (new / CONFIG_TOML).write_bytes(INITIAL_CONFIG.encode("utf-8"))
                    new.rename(directory)
                return f"Created profile: {directory}"
            if extras and not force:
                fail(
                    f"profile {directory} contains {', '.join(extras)}; --force is required"
                )
            _detach_profile(directory, force=force)
    except (OSError, ValueError) as exc:
        raise WorkspaceError(f"cannot edit profile {directory}: {exc}") from exc
    return f"Removed profile: {directory}"


def _detach_profile(directory: Path, *, force: bool) -> None:
    """Unpublish atomically; never recursively delete anything without --force."""
    identity = directory.lstat()
    staging = Path(
        tempfile.mkdtemp(prefix=".hgc-profile-", dir=directory.parent.parent)
    )
    detached = staging / "profile"
    backup = staging / CONFIG_TOML
    try:
        directory.rename(detached)
        if detached.resolve() != detached or not os.path.samestat(
            identity, detached.lstat()
        ):
            if not os.path.lexists(directory):
                detached.rename(directory)
            fail(
                f"profile changed while removing {directory}; retry (staging: {staging})"
            )
        if force:
            try:
                shutil.rmtree(detached)
            except OSError as exc:
                raise WorkspaceError(
                    f"profile detached; remaining files retained at {detached}: {exc}"
                ) from exc
        else:
            config = detached / CONFIG_TOML
            try:
                if config.is_file() and not config.is_symlink():
                    config.rename(backup)
                detached.rmdir()
            except OSError:
                if backup.exists() and not os.path.lexists(config):
                    backup.rename(config)
                if not os.path.lexists(directory):
                    detached.rename(directory)
                else:
                    fail(
                        f"profile changed while removing {directory}; previous entry retained at {staging}"
                    )
                raise
            backup.unlink(missing_ok=True)
    finally:
        if not any(staging.iterdir()):
            staging.rmdir()

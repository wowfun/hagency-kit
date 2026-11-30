from __future__ import annotations

import os
from collections import Counter
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Iterable

import typer

from hagency_cli.commands.shared import CommandGroup
from hagency_cli.paths import expand_path
from hagency_cli.workspace.catalog import (
    SkillCatalogEntry,
    catalog_entry,
    discover_catalog,
)
from hagency_cli.workspace.config import read_toml
from hagency_cli.workspace.discovery import (
    resolve_workspace_root,
    workspace_config_path,
)
from hagency_cli.workspace.skills import (
    SkillScan,
    is_archived_location,
    skill_skip_roots,
    workspace_source,
)
from hagency_cli.workspace.source_inputs import (
    classify_skill_input,
    is_explicit_path,
    remote_identity,
)
from hagency_cli.workspace.sources import Source, resolve_sources


@dataclass(frozen=True)
class CompletionCatalog:
    root: Path
    sources: dict[str, Source]
    skills: tuple[SkillCatalogEntry, ...]


def _completion_words() -> list[str]:
    from typer._click.shell_completion import split_arg_string

    raw = os.environ.get("COMP_WORDS") or os.environ.get("_TYPER_COMPLETE_ARGS", "")
    words = split_arg_string(raw)
    if "COMP_CWORD" in os.environ:
        try:
            words = words[: int(os.environ["COMP_CWORD"])]
        except ValueError:
            pass
    return words


def _raw_option_value(*names: str) -> str | None:
    words = _completion_words()
    value = None
    for index, word in enumerate(words):
        if word == "--":
            break
        option, separator, inline = word.partition("=")
        if option in names:
            if separator:
                value = inline
            elif index + 1 < len(words):
                value = words[index + 1]
    return value


def _context_value(ctx: typer.Context, key: str, *option_names: str) -> str | None:
    value = ctx.params.get(key)
    if isinstance(value, str) and value:
        return value
    return _raw_option_value(*option_names)


def _quiet_catalog(ctx: typer.Context) -> CompletionCatalog | None:
    root_value = _context_value(ctx, "root", "--root", "-r")
    checkout_dir = _context_value(ctx, "checkout_dir", "--checkout-dir")
    try:
        root = resolve_workspace_root(root_value, Path.cwd())
        registry = read_toml(workspace_config_path(root))
        sources = resolve_sources(
            registry, repo_root=root, checkout_override=checkout_dir, invalid={}
        )
        return CompletionCatalog(root, sources, ())
    except Exception:
        # Completion is best-effort and must stay silent.
        return None


def _profile_names(root: Path) -> tuple[str, ...]:
    profiles_root = root / "profiles"
    if not profiles_root.is_dir():
        return ()
    return tuple(
        path.parent.name
        for path in sorted(
            profiles_root.glob("*/config.toml"), key=lambda item: item.parent.name
        )
        if path.is_file()
    )


def _skill_candidates(
    root: Path,
    sources: dict[str, Source],
    names: set[str] | None = None,
    *,
    scope: Path | None = None,
) -> tuple[SkillCatalogEntry, ...]:
    if names is None:
        names = {"workspace", *sources}
    result = []
    for name in sorted(names & {"workspace", *sources}):
        try:
            if scope is None:
                result.extend(discover_catalog(root, sources, source_filters=[name]))
                continue
            source = workspace_source(root) if name == "workspace" else sources[name]
            base = source.path.resolve()
            narrowed = (
                scope.resolve() if scope.is_absolute() else (base / scope).resolve()
            )
            if narrowed.is_relative_to(base):
                scan = SkillScan(source, skill_skip_roots(name, sources))
                result.extend(
                    catalog_entry(name, source, path.name, path)
                    for path in scan.paths_under(narrowed)
                )
            elif base.is_relative_to(narrowed):
                result.extend(discover_catalog(root, sources, source_filters=[name]))
        except (OSError, RuntimeError):
            continue
    return tuple(result)


def _reference_completion(ctx: typer.Context, incomplete: str) -> list[tuple[str, str]]:
    catalog = _quiet_catalog(ctx)
    if catalog is None:
        return []
    name, separator, selector = incomplete.partition(":")
    names = {name} if separator and name in {"workspace", *catalog.sources} else None
    if separator and names is None:
        return []
    scope = Path(selector.rpartition("/")[0]) if names and "/" in selector else None
    catalog = replace(
        catalog,
        skills=_skill_candidates(catalog.root, catalog.sources, names, scope=scope),
    )
    return _items(_reference_values(catalog, include_sources=True), incomplete)


def _used_values(ctx: typer.Context) -> set[str]:
    used: set[str] = set()
    for value in ctx.params.values():
        if isinstance(value, str):
            used.add(value)
        elif isinstance(value, list | tuple):
            used.update(item for item in value if isinstance(item, str))
    return used


def _items(
    values: Iterable[tuple[str, str]],
    incomplete: str,
    *,
    excluded: set[str] | None = None,
) -> list[tuple[str, str]]:
    excluded = excluded or set()
    deduped: dict[str, str] = {}
    for value, help_text in values:
        if value in excluded or not value.startswith(incomplete):
            continue
        deduped.setdefault(value, help_text)
    return [(value, deduped[value]) for value in sorted(deduped)]


def _reference_values(
    catalog: CompletionCatalog,
    *,
    source_names: set[str] | None = None,
    include_sources: bool,
) -> list[tuple[str, str]]:
    skills = [
        skill
        for skill in catalog.skills
        if source_names is None or skill.source_name in source_names
    ]
    name_counts = Counter(skill.name for skill in skills)
    values: list[tuple[str, str]] = []
    if include_sources:
        names = (
            source_names
            if source_names is not None
            else {"workspace", *catalog.sources}
        )
        values.extend((name, "source") for name in names)
    values.extend(
        (skill.name, f"skill from {skill.source_name}")
        for skill in skills
        if name_counts[skill.name] == 1
    )
    values.extend((skill.reference, "exact skill selector") for skill in skills)
    return values


def complete_source(ctx: typer.Context, incomplete: str) -> list[tuple[str, str]]:
    catalog = _quiet_catalog(ctx)
    if catalog is None:
        return []
    return _items(
        ((name, "source") for name in catalog.sources),
        incomplete,
        excluded=_used_values(ctx),
    )


def complete_tool(ctx: typer.Context, incomplete: str) -> list[tuple[str, str]]:
    from hagency_cli.workspace.tool_catalog import catalog

    try:
        root = resolve_workspace_root(
            _context_value(ctx, "root", "--root", "-r"), Path.cwd()
        )
        tools = catalog(root, _context_value(ctx, "profile", "--profile"))
    except Exception:
        return []
    return _items(((name, "tool") for name in tools), incomplete)


def complete_source_or_workspace(
    ctx: typer.Context, incomplete: str
) -> list[tuple[str, str]]:
    catalog = _quiet_catalog(ctx)
    if catalog is None:
        return []
    return _items(
        ((name, "source") for name in ("workspace", *catalog.sources)),
        incomplete,
        excluded=_used_values(ctx),
    )


def complete_profile(ctx: typer.Context, incomplete: str) -> list[tuple[str, str]]:
    try:
        root = resolve_workspace_root(
            _context_value(ctx, "root", "--root", "-r"), Path.cwd()
        )
        profiles = _profile_names(root)
    except Exception:
        return []
    return _items(((name, "profile") for name in profiles), incomplete)


def complete_skill_add(ctx: typer.Context, incomplete: str) -> list[tuple[str, str]]:
    if is_explicit_path(incomplete):
        return _complete_path(incomplete, directories_only=True, skills_only=True)
    return _reference_completion(ctx, incomplete)


def complete_skill_reference(
    ctx: typer.Context, incomplete: str
) -> list[tuple[str, str]]:
    return _reference_completion(ctx, incomplete)


def complete_profile_remove_reference(
    ctx: typer.Context, incomplete: str
) -> list[tuple[str, str]]:
    catalog = _quiet_catalog(ctx)
    profile_name = ctx.params.get("name") or _raw_profile_name()
    if catalog is None or not isinstance(profile_name, str):
        return []
    try:
        profile = read_toml(catalog.root / "profiles" / profile_name / "config.toml")
        source_names = set(profile.get("skill", {}))
    except Exception:
        return []
    return _items(
        _reference_values(
            replace(
                catalog,
                skills=_skill_candidates(catalog.root, catalog.sources, source_names),
            ),
            source_names=source_names,
            include_sources=True,
        ),
        incomplete,
    )


def _raw_profile_name() -> str | None:
    return _raw_positional(
        "profile",
        "update",
        {
            "--root",
            "-r",
            "--description",
            "-AS",
            "--add-skill",
            "-RS",
            "--remove-skill",
            "-i",
            "--include",
            "-e",
            "--exclude",
        },
    )


def complete_selector(ctx: typer.Context, incomplete: str) -> list[tuple[str, str]]:
    catalog = _quiet_catalog(ctx)
    if catalog is None:
        return []
    reference = ctx.params.get("add_skill") or _raw_option_value("-AS", "--add-skill")
    if not isinstance(reference, str):
        return []
    source_name = _reference_source(catalog, reference)
    if source_name is None:
        catalog = replace(
            catalog, skills=_skill_candidates(catalog.root, catalog.sources)
        )
        source_name = _reference_source(catalog, reference)
        if source_name is None:
            return []
    else:
        catalog = replace(
            catalog,
            skills=_skill_candidates(catalog.root, catalog.sources, {source_name}),
        )
    values = [("*", "all skills")]
    values.extend(
        (skill.selector, f"skill {skill.name}")
        for skill in catalog.skills
        if skill.source_name == source_name
    )
    return _items(values, incomplete, excluded=_used_values(ctx))


def _reference_source(catalog: CompletionCatalog, reference: str) -> str | None:
    source_names = {"workspace", *catalog.sources}
    if reference in source_names:
        return reference
    source_name, separator, _selector = reference.partition(":")
    if separator and source_name in source_names:
        return source_name
    matches = {skill.source_name for skill in catalog.skills if skill.name == reference}
    if len(matches) == 1:
        return next(iter(matches))
    return None


def complete_directory(incomplete: str) -> list[tuple[str, str]]:
    return _complete_path(incomplete, directories_only=True)


def complete_file(incomplete: str) -> list[tuple[str, str]]:
    return _complete_path(incomplete, directories_only=False)


def _complete_path(
    incomplete: str, *, directories_only: bool, skills_only: bool = False
) -> list[tuple[str, str]]:
    raw = incomplete or "./"
    expanded = expand_path(raw, Path.cwd())
    directory = expanded if raw.endswith(("/", "\\")) else expanded.parent
    name_prefix = "" if raw.endswith(("/", "\\")) else expanded.name
    try:
        children = sorted(
            (
                child
                for child in directory.iterdir()
                if (not directories_only or child.is_dir())
                and child.name.startswith(name_prefix)
                and (not skills_only or not is_archived_location(child))
            ),
            key=lambda child: child.name,
        )
    except OSError:
        return []

    # Keep the typed prefix (including "./") and use slash for Bash on Windows.
    separator = "/" if os.environ.get("_HGC_COMPLETE") == "complete_bash" else os.sep
    end = max(raw.rfind("/"), raw.rfind("\\") if os.name == "nt" else -1) + 1
    prefix = raw[:end] if incomplete else ""
    return [
        (
            prefix + child.name + (separator if child.is_dir() else ""),
            "directory" if child.is_dir() else "file",
        )
        for child in children
    ]


def complete_install_selector(
    ctx: typer.Context, incomplete: str
) -> list[tuple[str, str]]:
    catalog = _quiet_catalog(ctx)
    reference = ctx.params.get("skill") or _raw_skill_input()
    if catalog is None or not isinstance(reference, str):
        return []
    try:
        parsed = classify_skill_input(reference, catalog.sources)
        if parsed.kind == "source":
            skills = _skill_candidates(catalog.root, catalog.sources, {parsed.value})
        elif parsed.kind == "path":
            path = expand_path(parsed.value, Path.cwd()).resolve()
            relevant = {
                name
                for name, root in (
                    ("workspace", catalog.root),
                    *((n, s.path) for n, s in catalog.sources.items()),
                )
                if path.is_relative_to(root) or root.is_relative_to(path)
            }
            skills = _skill_candidates(
                catalog.root, catalog.sources, relevant, scope=path
            )
        elif parsed.kind == "url":
            names = {
                s.name
                for s in catalog.sources.values()
                if s.remote
                and remote_identity(s.remote.url) == remote_identity(parsed.value)
            }
            skills = _skill_candidates(catalog.root, catalog.sources, names)
        else:
            return []
    except Exception:
        return []
    return _items(
        ((s.selector, s.name) for s in skills), incomplete, excluded=_used_values(ctx)
    )


def _raw_skill_input() -> str | None:
    return _raw_positional(
        "skill",
        "add",
        {
            "--root",
            "-r",
            "--path",
            "-p",
            "--dir",
            "-d",
            "--checkout-dir",
            "--skill",
            "-s",
            "--source-name",
            "--ref",
        },
    )


def _raw_positional(group: str, command: str, value_options: set[str]) -> str | None:
    """Typer can leave the positional unset during option completion."""
    words = _completion_words()
    group_names = CommandGroup.command_names(None, group)
    commands = CommandGroup.command_names(group, command)
    index = next(
        (
            i + 2
            for i, (g, c) in enumerate(zip(words, words[1:]))
            if g in group_names and c in commands
        ),
        len(words),
    )
    while index < len(words):
        word = words[index]
        if word == "--":
            return words[index + 1] if index + 1 < len(words) else None
        if word in value_options:
            index += 2
        elif word.startswith("-"):
            index += 1
        else:
            return word
    return None

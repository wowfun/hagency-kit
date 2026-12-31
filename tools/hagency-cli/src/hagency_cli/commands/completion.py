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
from hagency_cli.workspace.context import EffectiveConfig, effective_config
from hagency_cli.workspace.discovery import resolve_config_stack
from hagency_cli.workspace.selections import inspect_skill_selections
from hagency_cli.workspace.skills import (
    SkillScan,
    is_archived_location,
    resolve_skill_install_dir,
    skill_scans,
    skill_skip_roots,
)
from hagency_cli.workspace.source_inputs import (
    classify_skill_input,
    is_explicit_path,
    matching_remote_sources,
)
from hagency_cli.workspace.sources import Source, resolve_source_id


@dataclass(frozen=True)
class CompletionCatalog:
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


def _context_value(ctx: typer.Context, key: str) -> str | None:
    value = ctx.params.get(key)
    if isinstance(value, str) and value:
        return value
    for param in ctx.command.params:
        if param.name == key and param.param_type_name == "option":
            return _raw_option_value(*param.opts)
    return None


def _completion_config(ctx: typer.Context) -> EffectiveConfig:
    return effective_config(
        root_value=_context_value(ctx, "root"),
        config_value=_context_value(ctx, "config"),
        global_scope=bool(ctx.params.get("global_scope")),
        profile_name=_context_value(ctx, "profile"),
    )


def _quiet_catalog(ctx: typer.Context) -> CompletionCatalog | None:
    try:
        config = _completion_config(ctx)
        return CompletionCatalog(
            config.sources(_context_value(ctx, "checkout_dir"), invalid={}), ()
        )
    except Exception:
        # Completion is best-effort and must stay silent.
        return None


def _skill_candidates(
    sources: dict[str, Source],
    names: set[str] | None = None,
    *,
    scope: Path | None = None,
) -> tuple[SkillCatalogEntry, ...]:
    if names is None:
        names = set(sources)
    result = []
    for name in sorted(names & set(sources)):
        try:
            if scope is None:
                result.extend(discover_catalog(sources, source_filters=[name]))
                continue
            source = sources[name]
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
                result.extend(discover_catalog(sources, source_filters=[name]))
        except (OSError, RuntimeError):
            continue
    return tuple(result)


def _reference_completion(ctx: typer.Context, incomplete: str) -> list[tuple[str, str]]:
    catalog = _quiet_catalog(ctx)
    if catalog is None:
        return []
    typed_name, separator, selector = incomplete.partition(":")
    name = typed_name
    if separator:
        try:
            name = resolve_source_id(name, catalog.sources)
        except RuntimeError:
            return []
        incomplete = f"{name}:{selector}"
    names = {name} if separator and name in set(catalog.sources) else None
    if separator and names is None:
        return []
    scope = Path(selector.rpartition("/")[0]) if names and "/" in selector else None
    catalog = replace(
        catalog,
        skills=_skill_candidates(catalog.sources, names, scope=scope),
    )
    values = _reference_values(catalog, include_sources=True)
    if incomplete and not separator:
        values.extend(_short_source_names(catalog.sources, incomplete))
    matches = _items(values, incomplete)
    if separator and typed_name != name:
        return [
            (typed_name + value[len(name) :], help_text) for value, help_text in matches
        ]
    return matches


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
        names = source_names if source_names is not None else set(catalog.sources)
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
    values = [(name, "source") for name in catalog.sources]
    excluded = _used_values(ctx)
    for name, source_id in _short_source_names(catalog.sources, ""):
        if name in excluded or source_id in excluded:
            excluded.update((name, source_id))
        elif incomplete and name.startswith(incomplete):
            values.append((name, source_id))
    return _items(values, incomplete, excluded=excluded)


def _short_source_names(sources, prefix):
    counts = Counter(name.rsplit("/", 1)[-1] for name in sources)
    return [
        (short, name)
        for name in sources
        if "/" in name
        and (short := name.rsplit("/", 1)[-1]).startswith(prefix)
        and counts[short] == 1
    ]


def complete_config_object(
    ctx: typer.Context, incomplete: str
) -> list[tuple[str, str]]:
    kind = _raw_option_value("--type", "-t") or ctx.params.get("object_type") or "skill"
    if kind == "tool":
        return complete_tool(ctx, incomplete)
    if kind == "profile":
        return complete_profile(ctx, incomplete)
    if kind == "source":
        return complete_source(ctx, incomplete)
    try:
        config = _completion_config(ctx)
        sources = config.sources(_context_value(ctx, "checkout_dir"), invalid={})
        saved = config.data["skill"]
        prefix, colon, _ = incomplete.partition(":")
        ids = set(sources) | set(saved)
        selected = {resolve_source_id(prefix, ids)} & ids if colon else ids
        values = []
        for name in selected:
            label = prefix if colon else name
            values.append((f"{label}:*", "all skills in source"))
            values.extend(
                (f"{label}:{s}", "configured selector")
                for key in ("include", "exclude")
                for s in saved.get(name, {}).get(key, ())
                if isinstance(s, str)
            )
        candidates = _skill_candidates(sources, selected)
        if not colon:
            counts = Counter(entry.name for entry in candidates)
            values.extend(
                (entry.name, f"skill from {entry.source_name}")
                for entry in candidates
                if counts[entry.name] == 1
            )
        for entry in candidates:
            values.append(
                (
                    f"{prefix if colon else entry.source_name}:{entry.selector}",
                    "skill selector",
                )
            )
        return _items(values, incomplete, excluded=set(ctx.params.get("objects") or ()))
    except (OSError, RuntimeError, ValueError, TypeError):
        return []


def complete_tool(ctx: typer.Context, incomplete: str) -> list[tuple[str, str]]:
    from hagency_cli.workspace.tool_catalog import catalog

    try:
        tools = catalog(
            _context_value(ctx, "root"),
            _context_value(ctx, "profile"),
            config_value=_context_value(ctx, "config"),
            global_scope=bool(ctx.params.get("global_scope")),
        )
    except Exception:
        return []
    excluded = set(ctx.params.get("names") or ())
    excluded.update(ctx.params.get("depends_on") or ())
    excluded.update(ctx.params.get("objects") or ())
    if isinstance(target := ctx.params.get("name"), str) and target:
        excluded.add(target)
    return _items(
        ((name, "tool") for name in tools),
        incomplete,
        excluded=excluded,
    )


def complete_skill_check(ctx: typer.Context, incomplete: str) -> list[tuple[str, str]]:
    try:
        profile = _context_value(ctx, "profile")
        if profile:
            config = _completion_config(ctx)
            selected = inspect_skill_selections(
                profile,
                config.data,
                skill_scans(
                    config.sources(_context_value(ctx, "checkout_dir"), invalid={})
                ),
            )
            names = [link.name for link in selected.links]
            names.extend(
                Path(issue.selector).name
                for issue in selected.issues
                if issue.selector not in (None, "*")
            )
        else:
            directory = resolve_skill_install_dir(
                _context_value(ctx, "skills_path"),
                _context_value(ctx, "skills_root"),
                bool(ctx.params.get("global_destination")),
                Path.cwd(),
            )
            names = [path.name for path in directory.iterdir()]
        return _items(
            ((n, "skill") for n in names),
            incomplete,
            excluded=set(ctx.params.get("names") or ()),
        )
    except (OSError, RuntimeError, ValueError):
        return []


def complete_profile(ctx: typer.Context, incomplete: str) -> list[tuple[str, str]]:
    try:
        nodes = resolve_config_stack(
            Path.cwd(),
            mounts_only=True,
            root_value=_context_value(ctx, "root"),
            config_value=_context_value(ctx, "config"),
            global_only=bool(ctx.params.get("global_scope")),
        )
        profiles = {name for node in nodes for name in node.profiles()}
    except Exception:
        return []
    return _items(((name, "profile") for name in profiles), incomplete)


def complete_skill_add(ctx: typer.Context, incomplete: str) -> list[tuple[str, str]]:
    if _context_value(ctx, "profile"):
        return []
    if is_explicit_path(incomplete):
        return _complete_path(incomplete, directories_only=True, skills_only=True)
    return _reference_completion(ctx, incomplete)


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
    if _context_value(ctx, "profile"):
        return []
    catalog = _quiet_catalog(ctx)
    reference = ctx.params.get("skill") or _raw_positional(ctx, "skill", "add")
    if catalog is None or not isinstance(reference, str):
        return []
    try:
        parsed = classify_skill_input(reference, catalog.sources)
        if parsed.directory is not None:
            return []
        if parsed.kind == "source":
            skills = _skill_candidates(catalog.sources, {parsed.value})
        elif parsed.kind == "path":
            path = expand_path(parsed.value, Path.cwd()).resolve()
            relevant = {
                name
                for name, source in catalog.sources.items()
                if path.is_relative_to(source.path) or source.path.is_relative_to(path)
            }
            skills = _skill_candidates(catalog.sources, relevant, scope=path)
        elif parsed.kind == "url":
            names = {
                source.name
                for source in matching_remote_sources(parsed.value, catalog.sources)
            }
            skills = _skill_candidates(catalog.sources, names)
        else:
            return []
    except Exception:
        return []
    return _items(
        ((s.selector, s.name) for s in skills), incomplete, excluded=_used_values(ctx)
    )


def _raw_positional(ctx: typer.Context, group: str, command: str) -> str | None:
    """Typer can leave the positional unset during option completion."""
    value_options = {
        option
        for param in ctx.command.params
        if param.param_type_name == "option" and not param.is_flag
        for option in param.opts
    }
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

from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

from hagency_cli.workspace.errors import fail
from hagency_cli.workspace.events import Progress, emit_event
from hagency_cli.workspace.selections import inspect_skill_selections
from hagency_cli.workspace.skills import (
    discover_skill_dirs,
    is_archived_location,
    skill_scans,
    skill_skip_roots,
    source_relative_selector,
    source_skill_content,
)
from hagency_cli.workspace.sources import (
    Source,
    require_source_path,
    source_path_warning,
)


@dataclass(frozen=True)
class SkillCatalogEntry:
    source_name: str
    name: str
    selector: str
    path: Path

    @property
    def reference(self) -> str:
        return f"{self.source_name}:{self.selector}"


def dedupe_preserve_order(values: list[str]) -> list[str]:
    return list(dict.fromkeys(values))


def catalog_entry(
    source_name: str, source: Source, name: str, target: Path
) -> SkillCatalogEntry:
    selector = source_relative_selector(source, target)
    return SkillCatalogEntry(source_name, name, selector, target.resolve())


def source_health_warning(source: Source) -> str | None:
    path = source.path
    if unavailable := source_path_warning(source):
        return unavailable
    if is_archived_location(path):
        return f"deprecated source {source.name} is under an archive directory: {path}"
    content = source_skill_content(source)
    if content == "active":
        return None
    if content == "archived":
        return f"deprecated source {source.name} contains only archived skills: {path}"
    return f"source {source.name} contains no SKILL.md files: {path}"


def list_all_skill_rows(
    sources: dict[str, Source], *, progress: Progress | None = None
) -> list[SkillCatalogEntry]:
    rows = []
    for source_name, source in sources.items():
        if not source.path.exists():
            emit_event(
                progress,
                f"Warning: skipping missing source {source_name}: {source.path}",
                severity="warning",
            )
            continue
        if not source.path.is_dir():
            emit_event(
                progress,
                f"Warning: skipping non-directory source {source_name}: {source.path}",
                severity="warning",
            )
            continue
        skip_roots = skill_skip_roots(source_name, sources)
        for target in discover_skill_dirs(source.path, skip_roots=skip_roots):
            rows.append(catalog_entry(source_name, source, target.name, target))
    return rows


def validate_skill_source_filters(
    source_filters: list[str], sources: dict[str, Source]
) -> list[str]:
    selected = dedupe_preserve_order(source_filters)
    for source_name in selected:
        source = sources.get(source_name)
        if source is None:
            fail(f"unknown source: {source_name}")
        require_source_path(source)
    return selected


def list_filtered_skill_rows(
    sources: dict[str, Source], source_filters: list[str]
) -> list[SkillCatalogEntry]:
    rows = []
    for source_name in validate_skill_source_filters(source_filters, sources):
        source = sources[source_name]
        skip_roots = skill_skip_roots(source_name, sources)
        for target in discover_skill_dirs(source.path, skip_roots=skip_roots):
            rows.append(catalog_entry(source_name, source, target.name, target))
    return rows


def list_selected_skill_rows(
    sources: dict[str, Source],
    profile_name: str | None,
    config: dict,
    source_filters: list[str],
    progress: Progress | None,
) -> list[SkillCatalogEntry]:
    if source_filters:
        selected = validate_skill_source_filters(source_filters, sources)
        config = {
            **config,
            "skill": {
                name: selectors
                for name, selectors in config.get("skill", {}).items()
                if name in selected
            },
        }
    scans = skill_scans(sources)
    result = inspect_skill_selections(
        profile_name,
        config,
        scans,
        progress=progress,
    )
    if result.problems:
        fail("\n".join(result.problems))
    return [
        catalog_entry(
            link.source_name, scans[link.source_name].source, link.name, link.target
        )
        for link in result.links
    ]


def discover_catalog(
    sources: dict[str, Source],
    *,
    selected_config: dict | None = None,
    profile_name: str | None = None,
    source_filters: list[str] | None = None,
    progress: Progress | None = None,
) -> tuple[SkillCatalogEntry, ...]:
    filters = source_filters or []
    if selected_config is not None:
        entries = list_selected_skill_rows(
            sources, profile_name, selected_config, filters, progress
        )
    elif filters:
        entries = list_filtered_skill_rows(sources, filters)
    else:
        entries = list_all_skill_rows(sources, progress=progress)
    return tuple(entries)

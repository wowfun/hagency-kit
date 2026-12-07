from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path

from hagency_cli.workspace.errors import WorkspaceError, fail
from hagency_cli.workspace.events import Progress
from hagency_cli.workspace.skills import (
    SkillConflictUI,
    SkillLinkCandidate,
    SkillScan,
    install_skills,
    resolve_link_name_conflicts,
    resolve_selector,
    skill_scans,
    validate_skill_selector,
    validate_skills_dir,
)
from hagency_cli.workspace.sources import Source, source_path_warning


def require_string_list(value: object, *, field: str, source_name: str) -> list[str]:
    if not isinstance(value, list) or not all(isinstance(item, str) for item in value):
        fail(f"skill {source_name} field {field} must be a string list")
    return value


@dataclass
class SkillSelection:
    links: list[SkillLinkCandidate] = field(default_factory=list)
    issues: list[SelectionIssue] = field(default_factory=list)

    @property
    def problems(self) -> list[str]:
        return [issue.message for issue in self.issues]


@dataclass(frozen=True)
class SelectionIssue:
    source: str
    message: str
    selector: str | None = None
    field: str | None = None


def inspect_skill_selections(
    profile_name: str | None,
    profile: dict,
    scans: dict[str, SkillScan],
    *,
    invalid_sources: dict[str, str] | None = None,
    progress: Progress | None = None,
    collect_links: bool = True,
) -> SkillSelection:
    selection = SkillSelection()
    for source_name, config in profile.get("skill", {}).items():
        label = f"profile {profile_name}" if profile_name else "config"
        context = f"{label}, source {source_name}"
        if not isinstance(config, dict):
            selection.issues.append(
                SelectionIssue(source_name, f"{context}: skill entry must be a table")
            )
            continue
        scan = scans.get(source_name)
        unavailable = source_path_warning(scan.source) if scan is not None else None

        includes = []
        excluded = set()
        for key in ("include", "exclude"):
            try:
                values = require_string_list(
                    config.get(key, []), field=key, source_name=source_name
                )
            except WorkspaceError as exc:
                selection.issues.append(
                    SelectionIssue(source_name, f"{context}: {exc}")
                )
                continue
            for selector in values or (["*"] if key == "include" else []):
                label = f"{context}, {key} {selector!r}"
                if scan is None:
                    reason = (invalid_sources or {}).get(
                        source_name, f"unknown source: {source_name}"
                    )
                    selection.issues.append(
                        SelectionIssue(source_name, f"{label}: {reason}", selector, key)
                    )
                    continue
                try:
                    if unavailable:
                        validate_skill_selector(scan.source, selector)
                        selection.issues.append(
                            SelectionIssue(
                                source_name, f"{label}: {unavailable}", selector, key
                            )
                        )
                        continue
                    if (
                        key == "include"
                        and selector == "*"
                        and any(value != "*" for value in values)
                        and not scan.active
                    ):
                        continue
                    links = resolve_selector(
                        scan.source,
                        selector,
                        scan=scan,
                        progress=progress,
                        warning_context=f"{label}: ",
                        allow_name_conflicts=True,
                    )
                except WorkspaceError as exc:
                    selection.issues.append(
                        SelectionIssue(source_name, f"{label}: {exc}", selector, key)
                    )
                    continue
                if not collect_links:
                    continue
                explicit = (
                    key == "include"
                    and (scan.source.path / selector / "SKILL.md").is_file()
                )
                for name, target in links:
                    if key == "include":
                        includes.append(
                            SkillLinkCandidate(
                                name, source_name, target, explicit=explicit
                            )
                        )
                    else:
                        excluded.add(target.resolve())
        selection.links.extend(
            link for link in includes if link.target.resolve() not in excluded
        )
    return selection


def apply_skill_selections(
    profile: dict,
    sources: dict[str, Source],
    skills_dir: Path,
    *,
    link_mode: str,
    dry_run: bool,
    profile_name: str | None = None,
    invalid_sources: dict[str, str] | None = None,
    conflict_ui: SkillConflictUI | None = None,
    progress: Progress | None = None,
) -> tuple[SkillLinkCandidate, ...]:
    validate_skills_dir(skills_dir)
    scans = skill_scans(sources)
    selection = inspect_skill_selections(
        profile_name,
        profile,
        scans,
        invalid_sources=invalid_sources,
        progress=progress,
    )
    if selection.problems:
        fail("\n".join(selection.problems))
    selected = resolve_link_name_conflicts(
        selection.links,
        conflict_ui,
        sources={name: scan.source for name, scan in scans.items()},
        preview_conflicts=dry_run,
        destination=skills_dir,
        progress=progress,
    )
    install_skills(
        skills_dir, selected, link_mode=link_mode, dry_run=dry_run, progress=progress
    )
    return tuple(selected)

from __future__ import annotations

import shlex
import time
from collections.abc import Sequence
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Literal

from hagency_cli.workspace.context import effective_config
from hagency_cli.workspace.errors import WorkspaceError, fail
from hagency_cli.workspace.health import CheckedItem, CheckReport, Finding, stale_date
from hagency_cli.workspace.selections import inspect_skill_selections
from hagency_cli.workspace.skills import (
    directory_latest_mtime,
    is_archived_location,
    is_skill_link,
    name_conflict_message,
    read_skill_link_target,
    resolve_skill_install_dir,
    skill_candidate_groups,
    skill_scans,
    validate_skill_selector,
    validate_skills_dir,
)
from hagency_cli.workspace.source_history import (
    GitPathTimestamp,
    SourceHistory,
    inspect_remote_status,
    marker_was_renamed,
)
from hagency_cli.workspace.sources import (
    Source,
    default_sync_depth,
    resolve_source_id,
    source_path_warning,
)


@dataclass(frozen=True)
class SkillCheckItem(CheckedItem):
    source_name: str | None = None
    selector: str | None = None
    installed_path: Path | None = None
    target_path: Path | None = None
    updated_at: float | None = None
    updated_shallow: bool = False
    synced_at: float | None = None
    remote_state: str | None = None


@dataclass(frozen=True)
class SkillCheckReport(CheckReport[SkillCheckItem]):
    mode: Literal["installed", "profile"]
    target_label: str


class _Inspection:
    def __init__(
        self, sources, remote, stale_days, *, expects_full_history, scope_args
    ):
        self.scans = skill_scans(sources)
        self.deepest_first = sorted(
            self.scans.values(), key=lambda s: len(s.root.parts), reverse=True
        )
        self.remote = remote
        self.stale_days = stale_days
        self.expects_full_history = expects_full_history
        self.scope_args = scope_args
        self.now = time.time()
        self.histories: dict[str, SourceHistory] = {}
        self.timestamps: dict[tuple[str, str], GitPathTimestamp] = {}
        self.remote_states: dict[str, tuple[str, str]] = {}

    def source_for(self, target: Path) -> Source | None:
        return next(
            (scan.source for scan in self.deepest_first if scan.contains(target)), None
        )

    def missing(
        self, item: SkillCheckItem, source: Source | None
    ) -> tuple[Finding, str | None]:
        if item.healthy_status == "copied":
            return Finding("invalid", f"no SKILL.md at {item.target_path}"), None
        status = (
            "invalid"
            if item.target_path.exists()
            else ("removed" if source else "broken")
        )
        detail = f"no SKILL.md at {item.target_path}"
        hint = None
        scans = [self.scans[source.name]] if source else self.scans.values()
        for inventory in ("active", "archived"):
            matches = tuple(
                f"{scan.source.name}:{path.relative_to(scan.source.path).as_posix()}"
                for scan in scans
                for path in getattr(scan, inventory)
                if path.name == item.name and path != item.target_path
            )
            if matches:
                if (
                    source
                    and source.remote
                    and len(matches) == 1
                    and item.selector
                    and marker_was_renamed(
                        source, item.selector, matches[0].partition(":")[2]
                    )
                ):
                    status = "moved"
                    detail = f"Git records an exact marker rename to {matches[0]}"
                    if item.installed_path:
                        hint = shlex.join(
                            [
                                "hgc",
                                "skill",
                                "add",
                                matches[0],
                                "--path",
                                str(item.installed_path.parent),
                                *self.scope_args,
                            ]
                        )
                    else:
                        selector = matches[0].partition(":")[2]
                        hint = f"In the profile selection for {source.name}, replace {item.selector!r} with {selector!r}."
                else:
                    detail += f"; possible replacement: {', '.join(matches)}"
                break
        return Finding(status, detail), hint

    def history(self, source: Source) -> SourceHistory:
        if source.name not in self.histories:
            self.histories[source.name] = SourceHistory.read(source)
        return self.histories[source.name]

    def inspect_all(self, items: list[SkillCheckItem]) -> tuple[SkillCheckItem, ...]:
        selectors: dict[str, set[str]] = {}
        for item in items:
            scan = self.scans.get(item.source_name)
            if (
                item.target_path is not None
                and item.selector
                and scan
                and scan.source.remote
            ):
                selectors.setdefault(scan.source.name, set()).add(item.selector)
        for name, paths in selectors.items():
            source = self.scans[name].source
            if not source.path.is_dir():
                continue
            try:
                recent = self.history(source).recent_updates(source, paths)
            except (OSError, ValueError, WorkspaceError):
                # Use individual reads and their item-specific diagnostics.
                continue
            self.timestamps.update(
                ((name, path), stamp) for path, stamp in recent.items()
            )
        return tuple(self.inspect(item) for item in items)

    def inspect(self, item: SkillCheckItem) -> SkillCheckItem:
        path = item.target_path
        if path is None or item.findings:
            return item
        scan = self.scans.get(item.source_name)
        source = scan.source if scan else None
        if source and (unavailable := source_path_warning(source)):
            return replace(item, findings=(Finding("source-missing", unavailable),))
        findings = []
        try:
            if not (path / "SKILL.md").is_file():
                finding, hint = self.missing(item, source)
                findings.append(finding)
                item = replace(item, hint=hint)
            elif source and not self.scans[source.name].contains(path / "SKILL.md"):
                findings.append(Finding("invalid", f"SKILL.md outside source: {path}"))
            elif is_archived_location(path):
                findings.append(Finding("deprecated", str(path)))

            valid_marker = not any(f.severity == "error" for f in findings)
            if source and source.remote:
                history = self.history(source)
                item = replace(item, synced_at=history.synced_at)
                if valid_marker:
                    key = (source.name, item.selector)
                    if key not in self.timestamps:
                        self.timestamps[key] = history.updated(source, item.selector)
                    updated = self.timestamps[key]
                    item = replace(
                        item,
                        updated_at=updated.timestamp,
                        updated_shallow=updated.shallow_bounded,
                    )
                    if updated.shallow_bounded and self.expects_full_history:
                        findings.append(
                            Finding(
                                "shallow",
                                "Full history is configured; run hgc source sync to obtain it.",
                            )
                        )
                if self.remote:
                    if source.name not in self.remote_states:
                        self.remote_states[source.name] = inspect_remote_status(
                            source, history
                        )
                    state, detail = self.remote_states[source.name]
                    item = replace(item, remote_state=state)
                    if state != "up-to-date":
                        findings.append(
                            Finding(state, detail, source_scope=source.name)
                        )
            elif valid_marker and path.is_dir():
                item = replace(item, updated_at=directory_latest_mtime(path))
        except (OSError, RuntimeError, ValueError) as exc:
            findings.append(Finding("invalid", str(exc)))
        if not item.updated_shallow:
            findings.extend(
                stale_date("Updated", item.updated_at, self.stale_days, self.now)
            )
        findings.extend(stale_date("Synced", item.synced_at, self.stale_days, self.now))
        return replace(item, findings=tuple(findings))


def _profile_items(
    check, profile, config, sources, filters, invalid, names, destination
):
    selections = {
        k: v for k, v in config.get("skill", {}).items() if not filters or k in filters
    }
    selected = inspect_skill_selections(
        profile, {"skill": selections}, check.scans, invalid_sources=invalid
    )
    items = []
    for issue in selected.issues:
        source = sources.get(issue.source)
        selector = issue.selector
        name = Path(selector).name if selector and selector != "*" else issue.source
        if names and name not in names:
            continue
        item = SkillCheckItem(name=name, source_name=issue.source, selector=selector)
        if source and source_path_warning(source):
            items.append(
                replace(item, findings=(Finding("source-missing", issue.message),))
            )
            continue
        if source and selector and selector != "*" and issue.field == "include":
            try:
                path = validate_skill_selector(source, selector)
                if (
                    check.scans[source.name].contains(path)
                    and not (path / "SKILL.md").is_file()
                ):
                    items.append(replace(item, target_path=path))
                    continue
            except WorkspaceError:
                pass
        items.append(
            replace(item, findings=(Finding("selection-error", issue.message),))
        )
    for candidates in skill_candidate_groups(selected.links, sources, destination):
        if names and not any(link.name in names for link in candidates):
            continue
        if len(candidates) > 1:
            items.append(
                SkillCheckItem(
                    name=candidates[0].name,
                    findings=(
                        Finding("selection-error", name_conflict_message(candidates)),
                    ),
                )
            )
            continue
        link = candidates[0]
        source = sources[link.source_name]
        selector = link.target.relative_to(source.path).as_posix()
        item = SkillCheckItem(
            name=link.name,
            source_name=source.name,
            selector=selector,
            target_path=link.target,
        )
        items.append(item)
    return items


def check_skills(
    *,
    cwd: Path,
    names: Sequence[str] = (),
    source_filters: Sequence[str] = (),
    skills_path: str | None = None,
    skills_root: str | None = None,
    global_install: bool = False,
    profile_name: str | None = None,
    root_value: str | None = None,
    config_value: str | None = None,
    checkout_dir: str | None = None,
    remote: bool = False,
    stale_days: int | None = None,
) -> SkillCheckReport:
    if profile_name and (
        skills_path is not None or skills_root is not None or global_install
    ):
        fail("--profile cannot be combined with --dir, --path or --global")
    destination = resolve_skill_install_dir(
        skills_path, skills_root, global_install, cwd
    )
    config = effective_config(
        cwd, root_value=root_value, config_value=config_value, profile_name=profile_name
    )
    invalid = {}
    sources = config.sources(checkout_dir, invalid=invalid)
    selected_sources = {
        resolve_source_id(name, sources.keys() | invalid.keys())
        for name in source_filters
    }
    for name in selected_sources:
        if name not in sources:
            fail(invalid.get(name, f"unknown source: {name}"))
    scope_args = []
    for option, value in (
        ("--root", root_value),
        ("--config", config_value),
        ("--checkout-dir", checkout_dir),
    ):
        if value is not None:
            scope_args.extend([option, value])
    check = _Inspection(
        sources,
        remote,
        stale_days,
        expects_full_history=default_sync_depth(config.data) is None,
        scope_args=scope_args,
    )
    if profile_name:
        items = _profile_items(
            check,
            profile_name,
            config.data,
            sources,
            selected_sources,
            invalid,
            names,
            destination,
        )
    else:
        validate_skills_dir(destination)
        items = []
        try:
            installed = sorted(destination.iterdir()) if destination.is_dir() else []
        except OSError as exc:
            raise WorkspaceError(
                f"cannot inspect skill directory {destination}: {exc}"
            ) from exc
        for path in installed:
            if names and path.name not in names:
                continue
            try:
                linked = is_skill_link(path)
                if (
                    not names
                    and (not linked or path.is_file())
                    and not (path / "SKILL.md").is_file()
                ):
                    continue
                target = read_skill_link_target(path) if linked else path
                source = check.source_for(target) if linked else None
                if selected_sources and (
                    not source or source.name not in selected_sources
                ):
                    continue
                selector = (
                    target.resolve().relative_to(source.path.resolve()).as_posix()
                    if source
                    else None
                )
                item = SkillCheckItem(
                    name=path.name,
                    source_name=source.name if source else None,
                    selector=selector,
                    installed_path=path,
                    target_path=target,
                    healthy_status="ok" if linked else "copied",
                )
                items.append(item)
            except (OSError, RuntimeError) as exc:
                items.append(
                    SkillCheckItem(
                        name=path.name,
                        installed_path=path,
                        findings=(Finding("broken", str(exc)),),
                    )
                )
    for name in sorted(set(names) - {item.name for item in items}):
        items.append(
            SkillCheckItem(
                name=name,
                findings=(
                    Finding(
                        "selection-error" if profile_name else "not-found",
                        "no matching skill in this scope",
                    ),
                ),
            )
        )
    return SkillCheckReport(
        check.inspect_all(items),
        "profile" if profile_name else "installed",
        profile_name or str(destination),
    )

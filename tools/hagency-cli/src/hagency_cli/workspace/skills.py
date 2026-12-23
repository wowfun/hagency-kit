from __future__ import annotations

import os
import shutil
import stat
import subprocess
import tempfile
from collections.abc import Iterator
from dataclasses import dataclass
from functools import cached_property
from pathlib import Path, PureWindowsPath
from typing import Literal, Never, Protocol

from hagency_cli.files.links import (
    create_windows_junction,
    stage_windows_junctions,
    windows_case_sensitive,
)
from hagency_cli.paths import expand_path
from hagency_cli.workspace.errors import (
    SkillNameConflictError,
    SkillReferenceError,
    SkillSymlinkError,
    SourceNotReadyError,
    fail,
)
from hagency_cli.workspace.events import Progress, emit_event
from hagency_cli.workspace.sources import Source

ARCHIVE_DIRS = {"archived", "archive", "deprecated"}

SKIP_DISCOVERY_DIRS = {
    ".agents",
    ".codex",
    ".git",
    ".hg",
    ".local",
    ".references",
    ".svn",
    ".venv",
    "__pycache__",
    "node_modules",
    "target",
}


@dataclass(frozen=True)
class SkillLinkCandidate:
    name: str
    source_name: str
    target: Path
    explicit: bool = False


class SkillConflictUI(Protocol):
    def is_interactive(self) -> bool: ...

    def select(
        self, name: str, candidates: tuple[SkillLinkCandidate, ...]
    ) -> Path | None: ...


def iter_skill_name_matches(
    skill_name: str,
    scans: dict[str, SkillScan],
) -> list[tuple[str, Path]]:
    candidates: list[SkillLinkCandidate] = []
    for source_name, scan in scans.items():
        if not scan.source.path.is_dir():
            continue
        for target in scan.active:
            if target.name == skill_name:
                candidates.append(SkillLinkCandidate(skill_name, source_name, target))
    return [
        (candidate.source_name, candidate.target)
        for candidate in _prefer_non_plugin_candidates(
            candidates, {name: scan.source for name, scan in scans.items()}
        )
    ]


def split_source_selector_reference(
    value: str, sources: dict[str, Source]
) -> tuple[str, str] | None:
    source_name, separator, selector = value.partition(":")
    if not separator or source_name not in sources:
        return None
    if not selector:
        fail(f"skill reference {value!r} is missing selector after ':'")
    return (source_name, selector)


def source_relative_selector(source: Source, target: Path) -> str:
    try:
        return target.resolve().relative_to(source.path.resolve()).as_posix()
    except ValueError:
        return target.as_posix()


def _prefer_non_plugin_candidates(
    candidates: list[SkillLinkCandidate], sources: dict[str, Source]
) -> list[SkillLinkCandidate]:
    """Prefer implicit ordinary copies within validated source/name groups."""
    groups: dict[tuple[str, str], list[SkillLinkCandidate]] = {}
    for candidate in candidates:
        groups.setdefault((candidate.source_name, candidate.name), []).append(candidate)

    discarded: set[SkillLinkCandidate] = set()
    source_roots: dict[str, Path] = {}
    for (source_name, _name), group in groups.items():
        if len(group) == 1:
            continue
        if source_name not in source_roots:
            source_roots[source_name] = sources[source_name].path.resolve()
        root = source_roots[source_name]
        plugins = [
            candidate
            for candidate in group
            if "plugin"
            in candidate.target.resolve().relative_to(root).as_posix().casefold()
        ]
        if len(plugins) < len(group):
            discarded.update(
                candidate for candidate in plugins if not candidate.explicit
            )
    return [candidate for candidate in candidates if candidate not in discarded]


def resolve_skill_reference(
    value: str,
    sources: dict[str, Source],
    *,
    scans: dict[str, SkillScan] | None = None,
) -> tuple[str, str | None]:
    source_selector = split_source_selector_reference(value, sources)
    if source_selector is not None:
        return source_selector

    if value in sources:
        return (value, None)

    scans = scans if scans is not None else skill_scans(sources)
    matches = skill_name_selectors(value, scans)
    if not matches:
        fail_unknown_skill(value, sources, scans, label="source or skill")
    if len(matches) > 1:
        raise SkillReferenceError(
            value, tuple(f"{name}:{selector}" for name, selector in matches)
        )
    source_name, _selector = matches[0]
    return (source_name, value)


def skill_name_selectors(
    skill_name: str, scans: dict[str, SkillScan]
) -> list[tuple[str, str]]:
    """Exact (source, selector) pairs of the active skills a bare name denotes."""
    return [
        (name, source_relative_selector(scans[name].source, path))
        for name, path in iter_skill_name_matches(skill_name, scans)
    ]


def fail_unknown_skill(
    value: str,
    sources: dict[str, Source],
    scans: dict[str, SkillScan],
    *,
    label: str = "skill",
) -> Never:
    """Explain why a bare skill name matched no active skill."""
    archived = [
        f"{scan.source.name}:{source_relative_selector(scan.source, path)}"
        for scan in scans.values()
        for path in scan.archived
        if path.name == value
    ]
    if archived:
        fail(
            f"unknown {label}: {value}; deprecated skills require an exact path: {', '.join(archived)}"
        )
    unsynced = sorted(
        source.name
        for source in sources.values()
        if source.remote is not None and not source.path.exists()
    )
    if unsynced:
        raise SourceNotReadyError(
            f"unknown {label}: {value}; unsynced sources may contain it",
            tuple(unsynced),
        )
    fail(f"unknown {label}: {value}")


def is_archived_path(path: Path) -> bool:
    return any(
        part.casefold() in ARCHIVE_DIRS for part in Path(os.path.normpath(path)).parts
    )


def is_archived_location(path: Path) -> bool:
    return is_archived_path(path) or is_archived_path(path.resolve())


def _linked_directory(path: Path, canonical: Path) -> bool:
    if os.name != "nt":
        return path.is_symlink()
    try:
        info = path.lstat()
    except OSError:
        return True
    if not info.st_file_attributes & stat.FILE_ATTRIBUTE_REPARSE_POINT:
        return False
    # Cloud files may be reparse points without redirecting the directory.
    return (
        info.st_reparse_tag
        in {stat.IO_REPARSE_TAG_SYMLINK, stat.IO_REPARSE_TAG_MOUNT_POINT}
        or path.resolve() != canonical
    )


def _iter_skill_dirs(
    root: Path, skip_roots: set[Path], *, pruned: list[Path] | None
) -> Iterator[Path]:
    resolved_root = root.resolve()
    if any(resolved_root.is_relative_to(skip) for skip in skip_roots):
        return
    if pruned is not None and (
        is_archived_path(root) or is_archived_path(resolved_root)
    ):
        pruned.append(root)
        return

    for current, dirnames, filenames in os.walk(root):
        parent = Path(current)
        canonical_parent = resolved_root / parent.relative_to(root)
        children = []
        for name in dirnames:
            child = parent / name
            canonical = canonical_parent / name
            if name in SKIP_DISCOVERY_DIRS or _linked_directory(child, canonical):
                continue
            # With directory links pruned, descendants share the canonical root.
            if canonical in skip_roots:
                continue
            if pruned is not None and name.casefold() in ARCHIVE_DIRS:
                pruned.append(child)
            else:
                children.append(name)
        dirnames[:] = children
        marker = parent / "SKILL.md"
        if "SKILL.md" in filenames and marker.is_file():
            location = marker.resolve()
            if location.is_relative_to(resolved_root) and not any(
                location.is_relative_to(skip) for skip in skip_roots
            ):
                yield parent


def _walk_skills(
    root: Path, skip_roots: set[Path], *, pruned: list[Path] | None
) -> list[Path]:
    return sorted(_iter_skill_dirs(root, skip_roots, pruned=pruned), key=str)


def source_skill_content(source: Source) -> Literal["active", "archived", "empty"]:
    """Probe a registered source, stopping at the first skill in either category."""
    archives: list[Path] = []
    if next(_iter_skill_dirs(source.path, set(), pruned=archives), None) is not None:
        return "active"
    for root in archives:
        if next(_iter_skill_dirs(root, set(), pruned=None), None) is not None:
            return "archived"
    return "empty"


class SkillScan:
    """A command-local inventory. Scan archived subtrees only for diagnostics."""

    def __init__(self, source: Source, skip_roots: set[Path] | None = None):
        self.source = source
        self.root = source.path.resolve()
        self.skip_roots = {path.resolve() for path in (skip_roots or set())}
        self._archive_roots: list[Path] = []
        self._explicit_subtrees: dict[Path, list[Path]] = {}

    @cached_property
    def active(self) -> list[Path]:
        return _walk_skills(
            self.source.path, self.skip_roots, pruned=self._archive_roots
        )

    @cached_property
    def archived(self) -> list[Path]:
        # Populate the pruned roots even when diagnostics are requested first.
        _ = self.active
        return [
            path
            for root in self._archive_roots
            for path in _walk_skills(root, self.skip_roots, pruned=None)
        ]

    def paths_under(self, path: Path) -> list[Path]:
        root = path.resolve()
        if not self._contains_resolved(root) or is_archived_location(path):
            return []
        if root == self.root:
            return self.active
        if root not in self._explicit_subtrees:
            self._explicit_subtrees[root] = _walk_skills(
                root, self.skip_roots, pruned=[]
            )
        return self._explicit_subtrees[root]

    def _contains_resolved(self, target: Path) -> bool:
        return target.is_relative_to(self.root) and not any(
            target.is_relative_to(skip) for skip in self.skip_roots
        )

    def contains(self, path: Path) -> bool:
        return self._contains_resolved(path.resolve())


def discover_skill_dirs(
    root: Path, *, skip_roots: set[Path] | None = None
) -> list[Path]:
    return _walk_skills(root, {path.resolve() for path in skip_roots or ()}, pruned=[])


def deprecated_skill_message(source: Source, path: Path) -> str:
    return f"deprecated skill {source.name}:{source_relative_selector(source, path)} ({path})"


def validate_skill_selector(source: Source, selector: str) -> Path:
    """Keep selectors relative to the source, including through symlink parents."""
    if (
        not isinstance(selector, str)
        or not selector
        or Path(selector).is_absolute()
        or PureWindowsPath(selector).drive
        or selector.startswith("\\")
    ):
        fail(f"skill selector {selector!r} must be relative to source {source.name}")
    target = source.path / selector
    try:
        root = source.path.resolve()
        # Also reject Windows traversal in portable profile configurations when
        # validating on POSIX, where backslashes would otherwise be literal.
        portable_target = source.path / selector.replace("\\", "/")
        contained = target.resolve().is_relative_to(root) and (
            portable_target == target or portable_target.resolve().is_relative_to(root)
        )
    except (OSError, RuntimeError, ValueError) as exc:
        fail(f"cannot resolve skill selector {selector!r}: {exc}")
    if not contained:
        fail(f"skill selector {selector!r} is outside source {source.name}: {root}")
    return target


def require_unique_link_names(links: list[tuple[str, Path]]) -> None:
    seen: dict[str, Path] = {}
    for name, target in links:
        existing = seen.get(name)
        if existing is not None:
            fail(
                f"duplicate discovered skill name {name!r}: {existing} and {target}; "
                "use include with a more specific path prefix"
            )
        seen[name] = target


def format_selector_choices(source: Source, matches: list[tuple[str, Path]]) -> str:
    return ", ".join(source_relative_selector(source, path) for _name, path in matches)


def discover_skill_links(
    source: Source,
    *,
    prefix: str | None = None,
    skip_roots: set[Path] | None = None,
    scan: SkillScan | None = None,
    progress: Progress | None = None,
    warning_context: str = "",
) -> list[tuple[str, Path]]:
    scan = scan or SkillScan(source, skip_roots)
    if prefix is not None:
        return _skill_links_at_path(
            scan, validate_skill_selector(source, prefix), progress, warning_context
        )
    matches = [(path.name, path) for path in scan.active]
    if not matches:
        if scan.archived:
            fail(
                f"source {source.name} contains only deprecated skills; select an exact skill path"
            )
        fail(f"no SKILL.md files found in source {source.name}: {source.path}")
    return matches


def _skill_links_at_path(
    scan: SkillScan, target: Path, progress: Progress | None, warning_context: str
) -> list[tuple[str, Path]]:
    source = scan.source
    prefix = target.relative_to(source.path).as_posix()
    if not target.exists():
        fail(f"skill prefix for source {source.name} does not exist: {target}")
    if not scan.contains(target):
        fail(
            f"skill selector {prefix!r} is outside source {source.name}'s discovery scope"
        )
    marker = target / "SKILL.md"
    if marker.is_file():
        if not scan.contains(marker):
            fail(
                f"SKILL.md for selector {prefix!r} is outside source {source.name}'s discovery scope"
            )
        matches = [(target.name, target)]
        if is_archived_location(target):
            emit_event(
                progress,
                f"Warning: {warning_context}{deprecated_skill_message(source, target)}",
                severity="warning",
            )
    else:
        root = target.resolve()
        if is_archived_path(target) or is_archived_path(root):
            fail(f"deprecated directory {target}: select an exact skill path")
        matches = [(path.name, path) for path in scan.paths_under(target)]
        if not matches:
            fail(
                f"no SKILL.md files found in source {source.name} under prefix {prefix!r}: {source.path}"
            )
    return matches


def resolve_selector(
    source: Source,
    selector: str,
    *,
    skip_roots: set[Path] | None = None,
    allow_name_conflicts: bool = False,
    scan: SkillScan | None = None,
    name_scope: Path | None = None,
    progress: Progress | None = None,
    warning_context: str = "",
) -> list[tuple[str, Path]]:
    target = validate_skill_selector(source, selector)
    scan = scan or SkillScan(source, skip_roots)
    if selector == "*":
        matches = discover_skill_links(source, scan=scan)
    elif target.exists():
        matches = _skill_links_at_path(scan, target, progress, warning_context)
    else:
        paths = scan.active if name_scope is None else scan.paths_under(name_scope)
        matches = [(path.name, path) for path in paths if path.name == selector]
        if not matches:
            archived = [
                path for path in scan.archived if path.name == Path(selector).name
            ]
            hint = ""
            if archived:
                paths = ", ".join(
                    source_relative_selector(source, path) for path in archived
                )
                hint = f"; deprecated candidates require an exact path: {paths}"
            fail(
                f"skill selector {selector!r} for source {source.name} matched no candidates{hint}"
            )

    if not allow_name_conflicts:
        matches = [
            (candidate.name, candidate.target)
            for candidate in _prefer_non_plugin_candidates(
                [SkillLinkCandidate(name, source.name, path) for name, path in matches],
                {source.name: source},
            )
        ]
        if selector == "*":
            require_unique_link_names(matches)
        elif len(matches) > 1:
            fail(
                f"skill selector {selector!r} for source {source.name} matched multiple candidates. "
                f"Use a more specific selector: {format_selector_choices(source, matches)}"
            )
    return matches


def skill_candidate_groups(
    links: list[SkillLinkCandidate],
    sources: dict[str, Source],
    destination: Path | None,
) -> list[list[SkillLinkCandidate]]:
    candidates_by_name: dict[str, list[SkillLinkCandidate]] = {}
    resolved_by_name: dict[str, set[Path]] = {}
    case_sensitive = destination is None or windows_case_sensitive(destination)
    for link in _prefer_non_plugin_candidates(links, sources):
        name_key = link.name if case_sensitive else os.path.normcase(link.name)
        resolved = link.target.resolve()
        if resolved in resolved_by_name.setdefault(name_key, set()):
            continue
        resolved_by_name[name_key].add(resolved)
        candidates_by_name.setdefault(name_key, []).append(link)
    return list(candidates_by_name.values())


def name_conflict_message(candidates: list[SkillLinkCandidate]) -> str:
    choices = " and ".join(f"{c.source_name}: {c.target}" for c in candidates)
    return f"duplicate discovered skill name {candidates[0].name!r}: {choices}"


def resolve_link_name_conflicts(
    links: list[SkillLinkCandidate],
    conflict_ui: SkillConflictUI | None,
    *,
    sources: dict[str, Source],
    preview_conflicts: bool = False,
    destination: Path | None = None,
    progress: Progress | None = None,
) -> list[SkillLinkCandidate]:
    selected: list[SkillLinkCandidate] = []
    for candidates in skill_candidate_groups(links, sources, destination):
        name = candidates[0].name
        if len(candidates) == 1:
            selected.append(candidates[0])
            continue

        if preview_conflicts:
            emit_event(
                progress,
                f"conflict {name!r}: choose one source when running interactively",
            )
            for candidate in candidates:
                emit_event(
                    progress,
                    f"  candidate {candidate.source_name}: {candidate.target}",
                )
            continue
        if conflict_ui is None or not conflict_ui.is_interactive():
            raise SkillNameConflictError(name_conflict_message(candidates))

        try:
            choice = conflict_ui.select(name, tuple(candidates))
        except (OSError, RuntimeError) as exc:
            fail(f"interactive skill source selection failed for {name!r}: {exc}")
        if choice is None:
            fail(f"skill source selection cancelled for {name!r}")
        matching = next(
            (
                candidate
                for candidate in candidates
                if candidate.target.resolve() == choice.resolve()
            ),
            None,
        )
        if matching is None:
            fail(f"invalid skill source selected for {name!r}: {choice}")
        selected.append(matching)

    return selected


def is_windows_platform() -> bool:
    return os.name == "nt"


def default_link_mode() -> str:
    return "junction" if is_windows_platform() else "symlink"


def is_junction(path: Path) -> bool:
    if hasattr(path, "is_junction"):
        return path.is_junction()
    if os.name != "nt":
        return False
    try:
        return path.lstat().st_reparse_tag == stat.IO_REPARSE_TAG_MOUNT_POINT
    except (FileNotFoundError, NotADirectoryError):
        return False


def is_skill_link(path: Path) -> bool:
    return path.is_symlink() or is_junction(path)


def read_skill_link_target(link: Path) -> Path:
    value = os.readlink(link)
    if os.name == "nt":
        value = value.removeprefix("\\\\?\\").removeprefix("\\??\\")
        if value.startswith("UNC\\"):
            value = "\\\\" + value[4:]
    return Path(os.path.abspath(link.parent / value))


def directory_latest_mtime(root: Path) -> float | None:
    def unreadable(exc: OSError):
        raise exc

    latest = None
    for directory, children, files in os.walk(root, onerror=unreadable):
        parent = Path(directory)
        children[:] = [
            name
            for name in children
            if name not in SKIP_DISCOVERY_DIRS and not is_skill_link(parent / name)
        ]
        for name in files:
            stamp = (parent / name).lstat().st_mtime
            latest = stamp if latest is None else max(latest, stamp)
    return latest


def junction_failure_message(link: Path, target: Path, error: BaseException) -> str:
    return f"could not create junction {link} -> {target}: {error}"


def validate_skills_dir(skills_dir: Path) -> None:
    for candidate in (skills_dir, *skills_dir.parents):
        if not candidate.exists() and os.path.lexists(candidate):
            kind = "junction" if is_junction(candidate) else "symlink"
            fail(f"skills destination is a broken {kind}: {candidate}")
        if candidate.exists():
            if not candidate.is_dir():
                fail(f"skills destination is not a directory: {candidate}")
            return


def _create_skills_dir(skills_dir: Path) -> None:
    try:
        skills_dir.mkdir(parents=True, exist_ok=True)
    except OSError as exc:
        fail(f"could not create skills destination {skills_dir}: {exc}")


def _publish_link(staged: Path, link: Path, expected: os.stat_result) -> None:
    directory = Path(tempfile.mkdtemp(prefix=".hgc-previous-skill-", dir=link.parent))
    backup = directory / "previous"
    try:
        link.rename(backup)
        try:
            if not os.path.samestat(backup.lstat(), expected):
                fail(f"skill destination changed before publication: {link}")
            if os.name == "nt":
                staged.rename(link)
            else:
                os.link(staged, link, follow_symlinks=False)
        except BaseException:
            try:
                if os.path.lexists(link):
                    raise FileExistsError(link)
                backup.rename(link)
            except OSError as exc:
                raise OSError(
                    f"skill replacement failed; previous entry retained at {backup}"
                ) from exc
            raise
        if is_junction(backup):
            backup.rmdir()
        else:
            backup.unlink()
    finally:
        if not os.path.lexists(backup):
            directory.rmdir()


def install_skills(
    skills_dir: Path,
    candidates: list[SkillLinkCandidate] | tuple[SkillLinkCandidate, ...],
    *,
    link_mode: str,
    dry_run: bool,
    progress: Progress | None = None,
) -> None:
    if dry_run or os.name != "nt" or link_mode != "junction" or len(candidates) < 2:
        for candidate in candidates:
            install_skill(
                skills_dir,
                candidate.name,
                candidate.target,
                link_mode=link_mode,
                dry_run=dry_run,
                progress=progress,
            )
        return
    validate_skills_dir(skills_dir)
    updates = []
    for candidate in candidates:
        link = skills_dir / candidate.name
        target = candidate.target.resolve()
        if not target.is_dir():
            fail(f"junction target is not a directory: {target}")
        if is_junction(link) and link.resolve() == target:
            emit_event(progress, f"ok {link} -> {target}")
            continue
        if os.path.lexists(link) and not (is_junction(link) or link.is_symlink()):
            fail(f"refusing to overwrite non-junction: {link}")
        expected = link.lstat() if os.path.lexists(link) else None
        updates.append((link, target, expected))
    if not updates:
        return
    _create_skills_dir(skills_dir)
    with tempfile.TemporaryDirectory(
        prefix=".hgc-skill-batch-", dir=skills_dir
    ) as directory:
        staging = [
            (Path(directory) / str(i), target)
            for i, (_, target, _) in enumerate(updates)
        ]
        try:
            stage_windows_junctions(staging)
        except (OSError, subprocess.SubprocessError) as exc:
            link, target, _ = updates[0]
            fail(junction_failure_message(link, target, exc))
        for (staged, target), (link, _, expected) in zip(staging, updates, strict=True):
            emit_event(progress, f"junction {link} -> {target}")
            try:
                if expected is None:
                    staged.rename(link)
                else:
                    _publish_link(staged, link, expected)
            except OSError as exc:
                fail(junction_failure_message(link, target, exc))


def install_skill(
    skills_dir: Path,
    name: str,
    target: Path,
    *,
    link_mode: str,
    dry_run: bool,
    progress: Progress | None = None,
) -> None:
    validate_skills_dir(skills_dir)
    if not target.exists() and not dry_run:
        fail(f"link target does not exist: {target}")
    real_target = target.resolve() if target.exists() else target.absolute()
    link = skills_dir / name

    if link_mode == "copy":
        if os.path.lexists(link):
            fail(f"refusing to overwrite existing skill destination: {link}")
        emit_event(progress, f"copy {real_target} -> {link}")
        if not dry_run:
            if not real_target.is_dir():
                fail(f"copy target is not a directory: {real_target}")
            _create_skills_dir(skills_dir)
            shutil.copytree(real_target, link, symlinks=False)
        return

    if link_mode == "junction":
        if not is_windows_platform():
            fail("skill link mode junction is only supported on Windows")
        if not dry_run and not real_target.is_dir():
            fail(f"junction target is not a directory: {real_target}")
        expected = None
        if is_junction(link):
            existing = link.resolve()
            if existing == real_target:
                emit_event(progress, f"ok {link} -> {real_target}")
                return
            emit_event(progress, f"remove {link}")
            if not dry_run:
                expected = link.lstat()
        elif link.is_symlink():
            emit_event(progress, f"remove {link}")
            if not dry_run:
                expected = link.lstat()
        elif link.exists():
            fail(f"refusing to overwrite non-junction: {link}")

        emit_event(progress, f"junction {link} -> {real_target}")
        if not dry_run:
            _create_skills_dir(skills_dir)
            try:
                if expected is None:
                    create_windows_junction(link, real_target)
                else:
                    with tempfile.TemporaryDirectory(
                        prefix=".hgc-skill-", dir=link.parent
                    ) as directory:
                        staged = Path(directory) / "link"
                        create_windows_junction(staged, real_target)
                        _publish_link(staged, link, expected)
            except (OSError, subprocess.SubprocessError) as exc:
                fail(junction_failure_message(link, real_target, exc))
        return

    if link_mode != "symlink":
        fail(f"unsupported skill link mode: {link_mode}")

    expected = None
    if link.is_symlink():
        existing = link.resolve()
        if existing == real_target:
            emit_event(progress, f"ok {link} -> {real_target}")
            return
        emit_event(progress, f"remove {link}")
        if not dry_run:
            expected = link.lstat()
    elif link.exists():
        fail(f"refusing to overwrite non-symlink: {link}")

    emit_event(progress, f"link {link} -> {real_target}")
    if not dry_run:
        _create_skills_dir(skills_dir)
        try:
            if expected is None:
                os.symlink(real_target, link, target_is_directory=real_target.is_dir())
            else:
                with tempfile.TemporaryDirectory(
                    prefix=".hgc-skill-", dir=link.parent
                ) as directory:
                    staged = Path(directory) / "link"
                    os.symlink(
                        real_target, staged, target_is_directory=real_target.is_dir()
                    )
                    _publish_link(staged, link, expected)
        except OSError as exc:
            raise SkillSymlinkError(
                f"could not create symlink {link} -> {real_target}: {exc}",
                windows=is_windows_platform(),
            ) from exc


def skill_source(source_name: str, sources: dict[str, Source]) -> Source:
    source = sources.get(source_name)
    if source is None:
        fail(f"skill references unknown source: {source_name}")
    return source


DEFAULT_SKILLS_DIRECTORY = Path(".agents") / "skills"


LinkMode = Literal["symlink", "copy", "junction"]


def resolve_skill_install_dir(
    skills_path: str | None,
    skills_root: str | None,
    global_install: bool,
    cwd: Path,
) -> Path:
    if sum((skills_path is not None, skills_root is not None, global_install)) > 1:
        fail("skill destinations --path, --dir, and --global are mutually exclusive")
    if skills_path is not None:
        return expand_path(skills_path, cwd)

    if skills_root is not None:
        install_root = expand_path(skills_root, cwd)
    elif global_install:
        install_root = Path.home()
    else:
        install_root = cwd

    return install_root / DEFAULT_SKILLS_DIRECTORY


def resolve_link_mode(copy: bool, link_mode: LinkMode | None) -> str:
    if copy and link_mode in {"symlink", "junction"}:
        fail(f"--copy cannot be combined with --link-mode {link_mode}")
    mode = "copy" if copy else (link_mode or default_link_mode())
    if mode not in {"symlink", "copy", "junction"}:
        fail(f"unsupported skill link mode: {mode}")
    if mode == "junction" and not is_windows_platform():
        fail("skill link mode junction is only supported on Windows")
    return mode


def skill_skip_roots(source_name: str, sources: dict) -> set[Path] | None:
    source = sources.get(source_name)
    if source is None:
        return None
    return {
        other.path
        for other in sources.values()
        if other.path != source.path and other.path.is_relative_to(source.path)
    }


def skill_scans(sources: dict[str, Source]) -> dict[str, SkillScan]:
    return {
        name: SkillScan(source, skill_skip_roots(name, sources))
        for name, source in sources.items()
    }

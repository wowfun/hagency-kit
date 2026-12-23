"""Install selected skills through the workspace's persistent source model."""

from __future__ import annotations

from collections.abc import Iterable
from dataclasses import dataclass, replace
from pathlib import Path
from typing import Protocol

from hagency_cli.workspace.config import NodeDocuments
from hagency_cli.workspace.context import effective_config
from hagency_cli.workspace.discovery import resolve_writable_node
from hagency_cli.workspace.errors import (
    GitCommandError,
    SourceNotReadyError,
    fail,
)
from hagency_cli.workspace.events import Progress, emit_event
from hagency_cli.workspace.git import git_process
from hagency_cli.workspace.operations.sources import apply_source_registration
from hagency_cli.workspace.selections import apply_skill_selections
from hagency_cli.workspace.skills import (
    LinkMode,
    SkillConflictUI,
    SkillLinkCandidate,
    SkillScan,
    install_skills,
    is_archived_location,
    resolve_link_mode,
    resolve_link_name_conflicts,
    resolve_selector,
    resolve_skill_install_dir,
    resolve_skill_reference,
    skill_scans,
    skill_skip_roots,
    skill_source,
    source_relative_selector,
    validate_skill_selector,
    validate_skills_dir,
)
from hagency_cli.workspace.source_inputs import (
    SourceSelection,
    classify_skill_input,
    resolve_local_input,
    resolve_remote_input,
)
from hagency_cli.workspace.sources import (
    Source,
    add_source_entry,
    default_sync_depth,
    require_source_path,
    resolve_source_id,
)

class SkillSelectionUI(SkillConflictUI, Protocol):
    def choose_skills(
        self, candidates: tuple[SkillLinkCandidate, ...]
    ) -> tuple[Path, ...] | None: ...


@dataclass(frozen=True)
class SkillAddReport:
    source: Source | None
    registered: bool
    selected: tuple[SkillLinkCandidate, ...]
    destination: Path
    dry_run: bool
    provisional: bool = False


def _check_requested_ref(source: Source, ref: str) -> None:
    # Do not let Git discover a parent repository for a missing .git directory.
    git = ["git", "--git-dir=.git"]
    try:
        branch = git_process(
            [*git, "symbolic-ref", "--quiet", "HEAD"],
            cwd=source.path,
            timeout=10,
        )
        if branch.returncode not in {0, 1}:
            if not (source.path / ".git").exists():
                fail(f"source {source.name} is not a Git checkout: {source.path}")
            fail(f"cannot inspect HEAD in {source.path}: {branch.stderr.strip()}")
        if (
            not ref.startswith("refs/tags/")
            and branch.returncode == 0
            and branch.stdout.strip() == f"refs/heads/{ref.removeprefix('refs/heads/')}"
        ):
            return
        # Tags are valid clone refs and yield detached HEADs. Do not accept a
        # different checked-out branch just because its commit happens to match.
        if branch.returncode == 1 and not ref.startswith("refs/heads/"):
            tag = git_process(
                [
                    *git,
                    "rev-parse",
                    "--verify",
                    f"refs/tags/{ref.removeprefix('refs/tags/')}^{{commit}}",
                ],
                cwd=source.path,
                timeout=10,
            )
            head = git_process(
                [*git, "rev-parse", "--verify", "HEAD"],
                cwd=source.path,
                timeout=10,
            )
            if (
                tag.returncode == head.returncode == 0
                and tag.stdout.strip() == head.stdout.strip()
            ):
                return
    except GitCommandError as exc:
        fail(f"cannot inspect source {source.name} ref: {exc}")
    raise SourceNotReadyError(
        f"source {source.name} is not checked out at {ref!r}", (source.name,)
    )


def obtain_skill_source(
    selection: SourceSelection,
    *,
    config_path: Path,
    original: str | None,
    registry: dict,
    defaults: dict,
    ref: str | None,
    selectors: Iterable[str],
    dry_run: bool,
    progress: Progress | None,
) -> bool:
    """Register and obtain the checkout; return False for an unverified preview."""
    source = selection.source
    if selection.directory is not None:
        ref = selection.directory.ref
    if ref is not None:
        if source.remote is None:
            fail("--ref is only supported with a remote source")
        if source.remote.ref != ref:
            fail(
                f"source {source.name} is registered at {source.remote.ref!r}, not --ref {ref!r}; existing sources are never retargeted. Use {source.name}:<selector> without --ref to select from the registered source."
            )
    depth = default_sync_depth(defaults) if source.remote is not None else None
    missing = not source.path.exists()
    if missing or selection.new_entry is not None:
        for selector in selectors:
            validate_skill_selector(source, selector)
        if selection.new_entry is not None:
            if dry_run:
                emit_event(
                    progress, f"Would register source {source.name}: {source.path}"
                )
            else:
                add_source_entry(registry, source.name, selection.new_entry)
        apply_source_registration(
            source,
            config_path=config_path,
            original=original,
            new_registry=registry if selection.new_entry is not None else None,
            sync=missing,
            dry_run=dry_run,
            depth=depth,
            progress=progress,
        )
        if dry_run and missing:
            return False
        if selection.new_entry is not None and not dry_run:
            emit_event(progress, f"registered source {source.name}: {source.path}")
    require_source_path(source)
    if ref is not None:
        _check_requested_ref(source, ref)
    if selection.directory is not None:
        selector = selection.directory.selector
        target = validate_skill_selector(source, selector)
        if not (target / "SKILL.md").is_file():
            fail(f"skill directory {selector!r} does not contain SKILL.md")
    return True


def _select_candidates(
    selection: SourceSelection,
    *,
    selectors: tuple[str, ...],
    all_skills: bool,
    exact: str | None,
    scan: SkillScan,
    ui: SkillSelectionUI | None,
    dry_run: bool,
    destination: Path,
    progress: Progress | None,
) -> tuple[SkillLinkCandidate, ...]:
    source = selection.source
    if exact is not None:
        links = resolve_selector(source, exact, scan=scan, progress=progress)
        if len(links) != 1:
            fail(
                f"skill reference {source.name + ':' + exact!r} matched {len(links)} skills; choose one exact SOURCE:selector"
            )
        return (
            SkillLinkCandidate(
                links[0][0],
                source.name,
                links[0][1],
                explicit=(source.path / exact / "SKILL.md").is_file(),
            ),
        )
    scope = selection.scope_root.resolve()
    available_paths = scan.paths_under(selection.scope_root)
    available = tuple(
        SkillLinkCandidate(path.name, source.name, path) for path in available_paths
    )
    if selectors:
        selected = []
        allowed = {path.resolve() for path in available_paths}
        for selector in selectors:
            matches = resolve_selector(
                source,
                selector,
                scan=scan,
                allow_name_conflicts=True,
                name_scope=selection.scope_root,
                progress=progress,
            )
            explicit = (source.path / selector / "SKILL.md").is_file()
            for name, path in matches:
                target = path.resolve()
                archived = is_archived_location(path)
                if not target.is_relative_to(scope) or (
                    target not in allowed and not archived
                ):
                    fail(
                        f"skill selector {selector!r} is outside the input directory: {scope}"
                    )
                selected.append(
                    SkillLinkCandidate(name, source.name, path, explicit=explicit)
                )
    elif not available:
        fail(f"no SKILL.md files found in source {source.name}: {scope}")
    elif all_skills or len(available) == 1:
        selected = list(available)
    elif dry_run:
        for candidate in available:
            emit_event(
                progress, f"candidate {candidate.source_name}: {candidate.target}"
            )
        emit_event(
            progress,
            "Multiple skills require --skill/--all or interactive selection; installation selection is not yet verified",
        )
        return ()
    else:
        if ui is None or not ui.is_interactive():
            choices = ", ".join(
                str(c.target.relative_to(source.path.resolve())) for c in available
            )
            fail(
                f"multiple skills found: {choices}; use --skill SELECTOR (repeatable) or --all"
            )
        try:
            paths = ui.choose_skills(available)
        except (OSError, RuntimeError) as exc:
            fail(f"interactive skill selection failed: {exc}")
        if not paths:
            fail(
                "skill selection cancelled; source checkout and registration are retained"
            )
        chosen = {p.resolve() for p in paths}
        if not chosen.issubset({c.target.resolve() for c in available}):
            fail("invalid interactive skill selection")
        selected = [
            replace(c, explicit=True) for c in available if c.target.resolve() in chosen
        ]
    return tuple(
        resolve_link_name_conflicts(
            selected,
            ui,
            sources={source.name: source},
            preview_conflicts=dry_run,
            destination=destination,
            progress=progress,
        )
    )


def add_skills(
    *,
    skill: str | None = None,
    skills_path: str | None = None,
    skills_root: str | None = None,
    global_install: bool = False,
    copy: bool = False,
    link_mode: LinkMode | None = None,
    root_value: str | None = None,
    config_value: str | None = None,
    profile_name: str | None = None,
    checkout_dir: str | None = None,
    dry_run: bool = False,
    selectors: tuple[str, ...] = (),
    all_skills: bool = False,
    source_name: str | None = None,
    ref: str | None = None,
    cwd: Path,
    ui: SkillSelectionUI | None = None,
    progress: Progress | None = None,
) -> SkillAddReport:
    mode = resolve_link_mode(copy, link_mode)
    if profile_name is not None:
        if skill is not None:
            fail("cannot combine a skill argument with --profile")
        if selectors or all_skills or source_name is not None or ref is not None:
            fail(
                "--profile cannot be combined with --skill, --all, --source-name, or --ref"
            )
        destination = resolve_skill_install_dir(
            skills_path, skills_root, global_install, cwd
        )
        config = effective_config(
            cwd,
            root_value=root_value,
            config_value=config_value,
            profile_name=profile_name,
            progress=progress,
        )
        invalid: dict[str, str] = {}
        sources = config.sources(checkout_dir, invalid=invalid)
        emit_event(progress, f"Skills destination: {destination}")
        selected = apply_skill_selections(
            config.data,
            sources,
            destination,
            link_mode=mode,
            profile_name=profile_name,
            invalid_sources=invalid,
            dry_run=dry_run,
            conflict_ui=ui,
            progress=progress,
        )
        return SkillAddReport(
            None,
            False,
            selected,
            destination,
            dry_run,
        )
    if skill is None:
        fail("specify a skill input or --profile/-P")
    if selectors and all_skills:
        fail("--skill and --all are mutually exclusive")
    if any(not selector for selector in selectors):
        fail("--skill cannot be empty")
    if ref is not None and (
        not ref or ref.startswith("-") or any(c.isspace() for c in ref)
    ):
        fail("--ref must be a nonempty Git branch or tag")
    node = resolve_writable_node(
        cwd,
        root_value=root_value,
        config_value=config_value,
        global_scope=global_install,
    )
    root = node.anchor_root
    config_path = node.path
    documents = NodeDocuments()
    original, writable = documents.document(config_path)
    config = effective_config(
        cwd,
        root_value=root_value,
        config_value=config_value,
        progress=progress,
        read_layer=documents.data,
    )
    registry = config.data
    sources = config.sources(checkout_dir)
    destination = resolve_skill_install_dir(
        skills_path, skills_root, global_install, cwd
    )
    validate_skills_dir(destination)
    scans = skill_scans(sources)
    parsed = classify_skill_input(skill, sources)
    exact = parsed.selector
    if (parsed.kind in {"selector", "name"} or parsed.directory is not None) and (
        selectors or all_skills
    ):
        fail("an exact skill reference cannot be combined with --skill or --all")
    if parsed.kind in {"source", "selector", "name"}:
        if parsed.kind == "name":
            name, exact = resolve_skill_reference(skill, sources, scans=scans)
        else:
            name = parsed.value
        source = skill_source(name, sources)
        if (
            source_name is not None
            and resolve_source_id(source_name, sources) != source.name
        ):
            fail(
                f"--source-name {source_name!r} does not match the selected source {source.name!r}"
            )
        selection = SourceSelection(source, source.path)
    elif parsed.kind == "url":
        selection = resolve_remote_input(
            parsed,
            source_name=source_name,
            ref=ref,
            sources=sources,
            registry=registry,
            root=root,
            checkout_dir=checkout_dir,
            offline=dry_run,
            progress=progress,
        )
        if selection.directory is not None:
            exact = selection.directory.selector
    else:
        selection = resolve_local_input(
            parsed.value,
            cwd=cwd,
            source_name=source_name,
            sources=sources,
            registry=registry,
            root=root,
        )
    source = selection.source
    available = obtain_skill_source(
        selection,
        config_path=config_path,
        original=original,
        registry=writable,
        defaults=registry,
        ref=ref,
        selectors=(exact,) if exact is not None else selectors,
        dry_run=dry_run,
        progress=progress,
    )
    if not available:
        planned = (
            f"selection {source.name}:{exact}"
            if exact is not None
            else "candidate list"
        )
        emit_event(
            progress,
            f"Source is not available locally; {planned} and installation plan are not yet verified",
        )
        return SkillAddReport(source, False, (), destination, True, provisional=True)
    # A local directory naming the archived skill itself is an exact selection.
    if (
        parsed.kind == "path"
        and not selectors
        and is_archived_location(selection.scope_root)
        and (selection.scope_root / "SKILL.md").is_file()
    ):
        if selection.scope_root.is_relative_to(source.path):
            exact = selection.scope_root.relative_to(source.path).as_posix()
        else:
            exact = source_relative_selector(source, selection.scope_root)
            if not is_archived_location(source.path / exact):
                emit_event(
                    progress,
                    f"Warning: deprecated skill path {selection.scope_root}",
                    severity="warning",
                )
    selected = _select_candidates(
        selection,
        selectors=selectors,
        all_skills=all_skills,
        exact=exact,
        scan=scans.get(source.name)
        or SkillScan(source, skill_skip_roots(source.name, sources)),
        ui=ui,
        dry_run=dry_run,
        destination=destination,
        progress=progress,
    )
    install_skills(
        destination,
        selected,
        link_mode=mode,
        dry_run=dry_run,
        progress=progress,
    )
    return SkillAddReport(
        source,
        selection.new_entry is not None and not dry_run,
        selected,
        destination,
        dry_run,
        provisional=dry_run and not selected,
    )

"""Resolve skill inputs to persistent sources without changing the workspace."""

from __future__ import annotations

import os
import re
from collections.abc import Iterable
from dataclasses import dataclass, replace
from pathlib import Path, PureWindowsPath
from typing import Literal, Never
from urllib.parse import unquote

from hagency_cli.paths import expand_path
from hagency_cli.workspace.errors import display_remote_url, fail
from hagency_cli.workspace.events import Progress, emit_event
from hagency_cli.workspace.sources import (
    Source,
    advertised_refs,
    build_source_entry,
    remote_identity,
    repository_source_id,
    resolve_source_id,
    resolve_sources,
    validate_git_url,
    validate_source_name,
)


@dataclass(frozen=True)
class SkillInput:
    kind: Literal["path", "source", "selector", "url", "name"]
    value: str
    selector: str | None = None
    directory: GitHubSkillDirectory | None = None


@dataclass(frozen=True)
class SourceSelection:
    source: Source
    scope_root: Path
    new_entry: dict | None = None
    directory: GitHubSkillDirectory | None = None


@dataclass(frozen=True)
class GitHubSkillDirectory:
    url: str
    ref: str
    selector: str

    @property
    def ambiguous(self) -> bool:
        # A slash decoded inside the first URL segment explicitly ends the ref.
        return "/" not in self.ref and "/" in self.selector

    def match_ref(self, refs: Iterable[str]) -> GitHubSkillDirectory | None:
        if not self.ambiguous:
            return self if self.ref in refs else None
        tail = f"{self.ref}/{self.selector}"
        longest = max(
            (ref for ref in refs if tail.startswith(ref + "/")), key=len, default=None
        )
        if longest is None:
            return None
        return replace(self, ref=longest, selector=tail[len(longest) + 1 :])

    def registered_match(
        self, sources: dict[str, Source], name: str
    ) -> tuple[GitHubSkillDirectory, Source] | None:
        source = sources.get(name)
        if source is None:
            return None
        remote = source.remote
        if remote and remote_identity(remote.url) == remote_identity(self.url):
            ref = remote.ref
            short = (
                ref.split("/", 2)[2]
                if ref.startswith(("refs/heads/", "refs/tags/"))
                else ref
            )
            directory = self.match_ref((ref, short))
            if directory:
                return replace(directory, ref=ref), source
        _source_conflict(source)

    def resolve(
        self,
        sources: dict[str, Source],
        name: str,
        *,
        offline: bool,
        progress: Progress | None,
    ) -> GitHubSkillDirectory:
        registered = self.registered_match(sources, name)
        if registered is not None:
            return registered[0]
        if offline:
            if self.ambiguous:
                emit_event(
                    progress,
                    f"Offline preview assumes ref {self.ref!r} and path {self.selector!r}; encode slashes in the ref as %2F to specify the boundary.",
                    severity="warning",
                )
            return self
        patterns = [f"refs/{kind}/{self.ref}" for kind in ("heads", "tags")]
        if self.ambiguous:
            patterns += [prefix + "/*" for prefix in patterns]
        refs = advertised_refs(self.url, *patterns)
        resolved = self.match_ref(ref.split("/", 2)[2] for ref in refs)
        if resolved is None:
            fail(
                f"no advertised branch or tag matches {self.ref}/{self.selector} in {self.url}; use a branch or tag, not a commit permalink"
            )
        return resolved


def _source_conflict(source: Source) -> Never:
    details = f"local path {source.path}"
    if source.remote is not None:
        details = (
            f"{display_remote_url(source.remote.url)} at ref {source.remote.ref!r}"
        )
    fail(
        f"source already exists: {source.name} with a different URL or ref ({details}); existing sources are never retargeted. Use {source.name}:<selector> to select from the registered source."
    )


def parse_github_skill_directory(value: str) -> GitHubSkillDirectory | None:
    path = re.split(r"[?#]", value, maxsplit=1)[0]
    if not re.match(r"(?i:https?://github\.com)/[^/]+/[^/]+/[^/]", path):
        return None
    match = re.fullmatch(
        r"(?i:https://github\.com)/([\w.-]+)/([\w.-]+)/tree/([^/?#]+)/([^?#]+?)/?",
        path,
        re.ASCII,
    )
    if not match or re.search(r"[\x00-\x20\x7f]", value):
        fail(
            "expected a GitHub skill directory: https://github.com/OWNER/REPO/tree/REF/PATH"
        )
    owner, repo, raw_ref, raw_path = match.groups()
    repo = repo.removesuffix(".git")
    if owner in {".", ".."} or repo in {"", ".", ".."}:
        fail("invalid repository name in GitHub skill directory URL")
    try:
        ref = unquote(raw_ref, errors="strict")
        selector = unquote(raw_path, errors="strict")
    except UnicodeDecodeError:
        fail("invalid UTF-8 in GitHub skill directory URL")
    if (
        ref.startswith("-")
        or ref == "@"
        or re.search(r"[\x00-\x20\x7f~^:?*\[\\]", ref)
        or any(part in {"", ".", ".."} for part in ref.split("/"))
    ):
        fail(f"invalid branch or tag in GitHub skill directory URL: {ref!r}")
    if any(part in {"", ".", "..", "*"} for part in selector.split("/")) or re.search(
        r"[\x00-\x1f\x7f\\]", selector
    ):
        fail(f"invalid skill directory path in GitHub URL: {selector!r}")
    return GitHubSkillDirectory(f"https://github.com/{owner}/{repo}.git", ref, selector)


def is_explicit_path(value: str) -> bool:
    return (
        value in {".", "..", "~"}
        or value.startswith(("./", "../", ".\\", "..\\", "~/", "~\\", "/", "\\"))
        or bool(PureWindowsPath(value).drive)
    )


def classify_skill_input(value: str, sources: dict[str, Source]) -> SkillInput:
    source, separator, selector = value.partition(":")
    # Preserve absolute drive paths and URLs; bare names and the prefix of
    # repo:selector both follow the same registered-ID resolution rule.
    if not selector.startswith(("/", "\\")):
        source = resolve_source_id(source, sources)
    named_selector = (
        separator and source in sources and not selector.startswith(("/", "\\"))
    )
    if is_explicit_path(value) and not named_selector:
        return SkillInput("path", value)
    if not named_selector and (
        "://" in value or re.match(r"[^\s/@:]+@[^\s/:]+:", value)
    ):
        directory = parse_github_skill_directory(value)
        if directory is not None:
            return SkillInput("url", directory.url, directory=directory)
        validate_git_url(value)
        return SkillInput("url", value)
    if separator and source in sources:
        if not selector:
            fail(f"skill reference {value!r} is missing selector after ':'")
        return SkillInput("selector", source, selector)
    if not separator and source in sources:
        return SkillInput("source", source)
    if re.fullmatch(r"[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+", value):
        if any(part in {".", ".."} for part in value.split("/")):
            fail(f"invalid GitHub repository: {value}")
        return SkillInput("url", f"https://github.com/{value.removesuffix('.git')}.git")
    return SkillInput("name", value)


def _new_source(
    *, name: str, entry: dict, registry: dict, root: Path, checkout_dir: str | None
) -> SourceSelection:
    validate_source_name(name)
    if name in registry.get("source", {}):
        fail(f"source already exists: {name}")
    proposed = {**registry, "source": {**registry.get("source", {}), name: entry}}
    invalid = {}
    resolved = resolve_sources(
        proposed, repo_root=root, checkout_override=checkout_dir, invalid=invalid
    )
    if name in invalid:
        fail(invalid[name])
    source = resolved[name]
    if source.remote is not None:
        if source.path.exists() or source.path.is_symlink():
            fail(
                f"unregistered checkout path is occupied: {source.path}; register the checkout explicitly if it belongs to this repository, or use --checkout-dir"
            )
        # Validate the filesystem ancestor before persisting a source that cannot
        # be checked out. Do not follow dangling links into a new checkout.
        for parent in source.path.parents:
            if parent.is_symlink() and not parent.exists():
                fail(f"checkout ancestor is a broken symlink: {parent}")
            if parent.exists():
                if not parent.is_dir():
                    fail(f"checkout ancestor is not a directory: {parent}")
                break
        if checkout_dir is not None:
            entry = {**entry, "path": str(source.path)}
    return SourceSelection(source, source.path, entry)


def matching_remote_sources(url: str, sources: dict[str, Source]) -> list[Source]:
    identity = remote_identity(url)
    return [
        source
        for source in sources.values()
        if source.remote is not None and remote_identity(source.remote.url) == identity
    ]


def resolve_remote_input(
    parsed: SkillInput,
    *,
    source_name: str | None,
    ref: str | None,
    sources: dict[str, Source],
    registry: dict,
    root: Path,
    checkout_dir: str | None,
    offline: bool,
    progress: Progress | None,
) -> SourceSelection:
    url = parsed.value
    matches = matching_remote_sources(url, sources)
    if source_name is not None and matches:
        source_name = resolve_source_id(source_name, sources)
    if source_name is None and len(matches) > 1:
        fail("multiple sources match this URL; specify --source-name")
    if source_name is None and len(matches) == 1:
        source_name = matches[0].name
    name = repository_source_id(url, source_name)
    directory = parsed.directory
    if directory is not None:
        if ref is not None:
            fail("a GitHub skill directory URL already specifies the ref; omit --ref")
        directory = directory.resolve(sources, name, offline=offline, progress=progress)
        ref = directory.ref
    if name in sources:
        source = sources[name]
        if (
            source not in matches
            or source.remote is None
            or (ref is not None and source.remote.ref != ref)
        ):
            _source_conflict(source)
        return SourceSelection(source, source.path, directory=directory)
    if matches:
        fail(
            f"repository is already registered as {', '.join(source.name for source in matches)}"
        )
    _, entry = build_source_entry(
        name=name, url=url, path=None, ref=ref, remote_name=None
    )
    selection = _new_source(
        name=name, entry=entry, registry=registry, root=root, checkout_dir=checkout_dir
    )
    return replace(selection, directory=directory)


def resolve_local_input(
    value: str,
    *,
    cwd: Path,
    source_name: str | None,
    sources: dict[str, Source],
    registry: dict,
    root: Path,
) -> SourceSelection:
    input_path = expand_path(value, cwd)
    path = input_path.resolve()
    if not path.is_dir():
        fail(f"local source is not a directory: {path}")
    # Check the source named by the input before a directory link can make the
    # resolved path appear to belong to another source (or a new registration).
    logical_path = Path(os.path.abspath(input_path))
    owners = [
        (len(prefix.parts), source)
        for source in sources.values()
        for prefix in {source.path, source.path.resolve()}
        if logical_path.is_relative_to(prefix)
    ]
    if owners:
        _, owner = max(owners, key=lambda entry: entry[0])
        if not path.is_relative_to(owner.path.resolve()):
            fail(
                f"local path {input_path} resolves outside source {owner.name}: {path}"
            )
    matches = [
        source
        for source in sources.values()
        if path.is_relative_to(source.path.resolve())
    ]
    if source_name is not None:
        validate_source_name(source_name)
        if matches:
            source_name = resolve_source_id(source_name, sources)
        if source_name in sources:
            if sources[source_name] not in matches:
                fail(f"local path is outside source {source_name}: {path}")
            return SourceSelection(sources[source_name], input_path)
    elif matches:
        depth = max(len(source.path.resolve().parts) for source in matches)
        matches = [
            source for source in matches if len(source.path.resolve().parts) == depth
        ]
        if len(matches) != 1:
            fail(
                "multiple sources contain this path: "
                + ", ".join(s.name for s in matches)
                + "; use --source-name"
            )
        return SourceSelection(matches[0], input_path)
    selection = _new_source(
        name=source_name or path.name,
        entry={"path": str(path)},
        registry=registry,
        root=root,
        checkout_dir=None,
    )
    return SourceSelection(selection.source, input_path, selection.new_entry)

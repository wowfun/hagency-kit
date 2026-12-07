from __future__ import annotations

import os
import re
import shlex
import subprocess
import tempfile
import time
from collections.abc import Callable, Collection
from contextlib import nullcontext
from dataclasses import dataclass, replace
from pathlib import Path, PureWindowsPath
from typing import Any
from urllib.parse import unquote, urlsplit, urlunsplit

from hagency_cli.paths import expand_path
from hagency_cli.workspace.errors import (
    SourceNotReadyError,
    WorkspaceError,
    display_remote_url,
    fail,
)
from hagency_cli.workspace.events import Progress, emit_event
from hagency_cli.workspace.git import git_ok, git_process, run

GIT_NETWORK_RETRIES = 3


GIT_NETWORK_RETRY_DELAY_SECONDS = 0.25


GIT_SHALLOW_DEEPEN_STEPS = (50, 200, 1000)


class SourceSyncError(RuntimeError):
    pass


class SourceCannotFastForwardError(SourceSyncError):
    pass


@dataclass(frozen=True)
class Remote:
    name: str
    url: str
    ref: str


@dataclass(frozen=True)
class Source:
    name: str
    path: Path
    remote: Remote | None


def default_sync_depth(registry: dict) -> int | None:
    depth = registry.get("defaults", {}).get("depth")
    if depth is None:
        return None
    if isinstance(depth, bool) or not isinstance(depth, int) or depth <= 0:
        fail("defaults.depth must be a positive integer")
    return depth


def configured_checkout_dir(
    defaults: dict,
    *,
    checkout_override: str | None,
    windows: bool,
) -> str | None:
    if checkout_override:
        return checkout_override
    if windows:
        return defaults.get("checkout_dir_windows") or defaults.get("checkout_dir")
    return defaults.get("checkout_dir")


def _source_entries(registry: dict) -> dict:
    if "sources" in registry:
        fail("legacy [[sources]] config is no longer supported; use [source.<name>]")
    entries = registry.get("source", {})
    if not isinstance(entries, dict):
        fail("source must be a table")
    return entries


def resolve_sources(
    registry: dict,
    *,
    repo_root: Path,
    checkout_override: str | None,
    only: str | None = None,
    invalid: dict[str, str] | None = None,
) -> dict[str, Source]:
    source_entries = _source_entries(registry)
    defaults = registry.get("defaults", {})
    if not isinstance(defaults, dict):
        fail("defaults must be a table")
    for field in ("checkout_dir", "checkout_dir_windows", "remote_name", "remote_ref"):
        if field in defaults and not isinstance(defaults[field], str):
            fail(f"defaults.{field} must be a string")
    checkout_dir_value = configured_checkout_dir(
        defaults,
        checkout_override=checkout_override,
        windows=os.name == "nt",
    )
    checkout_dir = (
        expand_path(checkout_dir_value, repo_root) if checkout_dir_value else None
    )
    default_sync_depth(registry)
    default_remote_name = defaults.get("remote_name", "origin")
    default_remote_ref = defaults.get("remote_ref", "main")

    sources: dict[str, Source] = {}
    checkout_owners: dict[Path, str] = {}
    for name, raw_source in source_entries.items():
        if only is not None and name != only:
            continue
        try:
            source = _resolve_source(
                name,
                raw_source,
                repo_root,
                checkout_dir,
                default_remote_name,
                default_remote_ref,
            )
            if source.remote is not None:
                try:
                    destination = source.path.resolve()
                except (OSError, RuntimeError) as exc:
                    fail(f"cannot resolve checkout path for {name}: {exc}")
                owner = checkout_owners.setdefault(destination, name)
                if owner != name:
                    fail(
                        f"repository IDs {owner!r} and {name!r} use the same checkout: {source.path}"
                    )
            sources[name] = source
        except WorkspaceError as exc:
            if invalid is None:
                raise
            invalid[name] = str(exc)
    return sources


def _resolve_source(
    name: str,
    raw_source: object,
    repo_root: Path,
    checkout_dir: Path | None,
    default_remote_name: str,
    default_remote_ref: str,
) -> Source:
    validate_source_name(name)
    if not isinstance(raw_source, dict):
        fail(f"source {name} must be a table")
    if "path" in raw_source and not isinstance(raw_source["path"], str):
        fail(f"source {name} path must be a string")
    if "\0" in raw_source.get("path", ""):
        fail(f"source {name} path contains a null character")
    raw_remote = raw_source.get("remote")
    if raw_remote is not None:
        if not isinstance(raw_remote, dict):
            fail(f"source {name} remote must be a table")
        for field in ("url", "name", "ref"):
            if field in raw_remote and not isinstance(raw_remote[field], str):
                fail(f"source {name} remote.{field} must be a string")
    remote = None
    if raw_remote is not None:
        url = raw_remote.get("url")
        if not url:
            fail(f"source {name} remote is missing required field: url")
        repository_source_id(url, name)
        if is_local_git_address(url):
            url = str(expand_path(url, repo_root).resolve())
        remote = Remote(
            name=raw_remote.get("name") or default_remote_name,
            url=url,
            ref=raw_remote.get("ref") or default_remote_ref,
        )

    raw_path = raw_source.get("path")
    if raw_path:
        path = expand_path(raw_path, repo_root)
        if remote and Path(*path.parts[-len(Path(name).parts) :]) != Path(name):
            fail(f"checkout path for {name} must end in {name}: {path}")
    elif remote and checkout_dir:
        path = checkout_dir / name
    else:
        fail(
            f"source {name} needs path, or a remote with defaults.checkout_dir; "
            "use source add --checkout-dir DIR to set a per-source checkout"
        )

    return Source(name, path, remote)


def raw_source_by_name(registry: dict, name: str) -> dict | None:
    return registry.get("source", {}).get(name)


def validate_git_url(value: str, *, allow_local: bool = False) -> None:
    if not value or any(ord(c) < 32 or ord(c) == 127 for c in value):
        fail("Git repository addresses cannot be empty or contain control characters")
    if (
        allow_local
        and "://" not in value
        and not re.match(r"[^\s/@:]+@[^\s/:]+:", value)
    ):
        # Explicit source registration also accepts Git's local clone addresses.
        # Keep paths containing spaces, including native Windows paths.
        if value.startswith("-"):
            fail("Git repository addresses cannot start with '-'")
        return
    if any(c.isspace() for c in value):
        fail("Git repository URLs cannot contain whitespace or control characters")
    if re.match(r"[^\s/@:]+@[^\s/:]+:.+", value):
        return
    try:
        parsed = urlsplit(value)
        hostname = parsed.hostname
        parsed.port  # Validate a malformed authority before registering a source.
    except ValueError as exc:
        fail(f"invalid Git repository URL: {display_remote_url(value)}: {exc}")
    if parsed.scheme not in {"https", "http", "ssh", "git", "file"}:
        fail(f"unsupported Git URL: {display_remote_url(value)}")
    if not parsed.path or (parsed.scheme != "file" and not hostname):
        fail(f"invalid Git repository URL: {display_remote_url(value)}")
    if parsed.query or parsed.fragment:
        fail("Git repository URLs cannot contain a query or fragment; use --ref")
    if hostname == "github.com" and len(parsed.path.strip("/").split("/")) != 2:
        fail(
            "use a repository root URL to register a Git source; pass a GitHub skill directory URL to 'hgc skill add'"
        )


def is_git_url(value: str) -> bool:
    return (
        value.startswith(("http://", "https://", "ssh://"))
        or value.startswith("git@")
        or (":" in value and "/" in value and not value.startswith(("/", ".")))
    )


def is_local_git_address(url: str) -> bool:
    return "://" not in url and (
        bool(PureWindowsPath(url).drive) or not re.match(r"[^\s/:\\]+:", url)
    )


def repository_source_id(url: str, name: str | None = None) -> str:
    """Use the explicit source ID, or infer owner/repo from the address."""
    validate_git_url(url, allow_local=True)
    if "://" in url:
        address = urlsplit(url)
        path = unquote(address.path) if address.scheme == "file" else address.path
    elif is_local_git_address(url):
        path = url.replace("\\", "/")
    else:
        path = url.partition(":")[2]
    parts = path.strip("/").removesuffix(".git").split("/")
    inferred = "/".join(parts[-2:]) if len(parts) >= 2 else None
    source_id = name if name is not None else inferred
    if source_id is None:
        fail(
            f"cannot infer owner/repo from {display_remote_url(url)}; specify --name ID"
        )
    validate_source_name(source_id)
    if any(part.casefold() == ".git" for part in source_id.split("/")):
        fail(f"unsafe repository source ID: {source_id!r}")
    return source_id


def remote_identity(value: str) -> str:
    """Normalize GitHub suffixes without merging transports or other Git hosts."""
    try:
        parsed = urlsplit(value)
    except ValueError:
        # An existing checkout may contain a malformed URL. It cannot match a
        # validated registry URL, but should still produce the mismatch diagnostic.
        return value
    if parsed.hostname == "github.com":
        path = parsed.path.rstrip("/").removesuffix(".git")
        return urlunsplit(
            (parsed.scheme, parsed.netloc, path, parsed.query, parsed.fragment)
        )
    if re.match(r"[^\s/@:]+@github\.com:", value):
        return value.rstrip("/").removesuffix(".git")
    return value


def resolve_source_add_args(
    source: str, *, name: str | None, url: str | None
) -> tuple[str, str | None]:
    if is_git_url(source):
        if url:
            fail("source add URL positional cannot be combined with --url")
        return (repository_source_id(source, name), source)
    if name:
        fail("--name can only be used when the positional source is a URL")
    return (source, url)


def validate_source_name(name: str) -> None:
    if not name or any(
        part in {"", ".", ".."} or not re.fullmatch(r"[A-Za-z0-9_.-]+", part)
        for part in name.split("/")
    ):
        fail(f"unsafe source name: {name!r}")


def build_source_entry(
    *,
    name: str,
    url: str | None,
    path: str | None,
    ref: str | None,
    remote_name: str | None,
) -> tuple[str, dict]:
    validate_source_name(name)
    if not url and not path:
        fail("source add requires --url or --path")
    if not url and (ref or remote_name):
        fail("--ref and --remote-name require --url")

    entry: dict[str, Any] = {}
    if path:
        entry["path"] = path
    if url:
        remote: dict[str, str] = {"url": url}
        if remote_name:
            remote["name"] = remote_name
        if ref:
            remote["ref"] = ref
        entry["remote"] = remote
    return (name, entry)


def add_source_entry(registry: dict, name: str, entry: dict) -> None:
    sources = registry.setdefault("source", {})
    if not isinstance(sources, dict):
        fail("source must be a table")
    if name in sources:
        fail(f"source already exists: {name}")
    sources[name] = entry


def remove_source_entry(registry: dict, name: str) -> dict:
    sources = _source_entries(registry)
    if name in sources:
        return sources.pop(name)
    fail(f"unknown source: {name}")


def resolve_source_id(name: str, ids: Collection[str]) -> str:
    """Expand a bare repository name; leave unknown inputs to their owning command."""
    if name in ids or "/" in name:
        return name
    matches = sorted(key for key in ids if key.endswith("/" + name))
    if len(matches) > 1:
        fail(f"ambiguous source {name!r}; use a full ID: {', '.join(matches)}")
    return matches[0] if matches else name


def select_sources(sources: dict[str, Source], names: list[str]) -> list[Source]:
    selected = []
    seen = set()
    for name in names:
        source = sources.get(name)
        if source is None:
            fail(f"unknown source: {name}")
        if name not in seen:
            selected.append(source)
            seen.add(name)
    return selected


def transfer_args(depth: int | None, checkout: Path | None = None) -> list[str]:
    if depth is not None:
        return ["--depth", str(depth)]
    if checkout is None:
        return ["--filter=blob:none"]
    if is_shallow_repository(checkout):
        return ["--filter=blob:none", "--unshallow"]
    # Let Git preserve the remote's existing filter (including no filter).
    return []


def deepen_args(depth: int) -> list[str]:
    return ["--deepen", str(depth)]


def remote_tracking_ref(remote: Remote) -> str:
    return f"refs/remotes/{remote.name}/{remote.ref}"


def remote_tracking_name(remote: Remote) -> str:
    return f"{remote.name}/{remote.ref}"


def remote_tracking_refspec(remote: Remote) -> str:
    return f"+refs/heads/{remote.ref}:{remote_tracking_ref(remote)}"


def git_network_label(cmd: list[str]) -> str:
    if len(cmd) >= 2 and cmd[0] == "git":
        return f"git {cmd[1]}"
    return cmd[0]


def run_git_network(
    cmd: list[str],
    *,
    cwd: Path | None = None,
    dry_run: bool = False,
    progress: Progress | None = None,
) -> subprocess.CompletedProcess[str] | None:
    for attempt in range(GIT_NETWORK_RETRIES + 1):
        try:
            return run(cmd, cwd=cwd, dry_run=dry_run, progress=progress)
        except subprocess.CalledProcessError:
            if attempt == GIT_NETWORK_RETRIES:
                raise
            retry = attempt + 1
            emit_event(
                progress,
                f"retry {retry}/{GIT_NETWORK_RETRIES} after {git_network_label(cmd)} failed",
            )
            time.sleep(GIT_NETWORK_RETRY_DELAY_SECONDS * (2**attempt))


def is_shallow_repository(cwd: Path) -> bool:
    result = git_process(
        ["git", "rev-parse", "--is-shallow-repository"],
        cwd=cwd,
    )
    return result.returncode == 0 and result.stdout.strip() == "true"


def is_ancestor(cwd: Path, ancestor: str, descendant: str) -> bool:
    return git_ok(["git", "merge-base", "--is-ancestor", ancestor, descendant], cwd=cwd)


def has_merge_base(cwd: Path, left: str, right: str) -> bool:
    result = git_process(
        ["git", "merge-base", left, right],
        cwd=cwd,
    )
    return result.returncode == 0


def git_output(cmd: list[str], *, cwd: Path) -> str:
    result = git_process(
        cmd,
        cwd=cwd,
        check=True,
    )
    return result.stdout.strip()


def fetch_remote_branch(
    source: Source,
    remote: Remote,
    *,
    dry_run: bool,
    history_args: list[str],
    progress: Progress | None = None,
) -> None:
    run_git_network(
        [
            "git",
            "fetch",
            *history_args,
            remote.name,
            remote_tracking_refspec(remote),
        ],
        cwd=source.path,
        dry_run=dry_run,
        progress=progress,
    )


def deepen_remote_branch(
    source: Source, remote: Remote, depth: int, *, progress: Progress | None = None
) -> None:
    run_git_network(
        [
            "git",
            "fetch",
            *deepen_args(depth),
            remote.name,
            remote_tracking_refspec(remote),
        ],
        cwd=source.path,
        dry_run=False,
        progress=progress,
    )


def ensure_fast_forwardable(
    source: Source, remote: Remote, *, progress: Progress | None = None
) -> None:
    upstream = remote_tracking_ref(remote)
    upstream_name = remote_tracking_name(remote)
    if is_ancestor(source.path, "HEAD", upstream):
        return

    if is_shallow_repository(source.path):
        for deepen_step in GIT_SHALLOW_DEEPEN_STEPS:
            deepen_remote_branch(source, remote, deepen_step, progress=progress)
            if is_ancestor(source.path, "HEAD", upstream):
                return

    if has_merge_base(source.path, "HEAD", upstream):
        raise SourceCannotFastForwardError(
            f"cannot fast-forward {remote.ref}: local checkout has commits not in {upstream_name}"
        )
    if is_shallow_repository(source.path):
        raise SourceCannotFastForwardError(
            f"cannot fast-forward {remote.ref}: shallow checkout still lacks common history with {upstream_name}"
        )
    raise SourceCannotFastForwardError(
        f"cannot fast-forward {remote.ref}: no common history with {upstream_name}"
    )


def reanchor_source_branch(
    source: Source, remote: Remote, *, progress: Progress | None = None
) -> None:
    status = git_output(
        ["git", "status", "--porcelain=v1", "--untracked-files=all"],
        cwd=source.path,
    )
    if status:
        raise SourceSyncError(
            f"cannot reanchor {remote.ref}: checkout has staged, tracked, or untracked changes"
        )

    upstream = remote_tracking_name(remote)
    old_head = git_output(["git", "rev-parse", "HEAD"], cwd=source.path)
    new_head = git_output(["git", "rev-parse", upstream], cwd=source.path)
    run(
        ["git", "checkout", "--no-overwrite-ignore", "-B", remote.ref, upstream],
        cwd=source.path,
        dry_run=False,
        progress=progress,
    )
    actual_head = git_output(["git", "rev-parse", "HEAD"], cwd=source.path)
    if actual_head != new_head:
        raise SourceSyncError(
            f"reanchor {remote.ref} did not reach {upstream}: expected {new_head}, got {actual_head}"
        )
    emit_event(
        progress,
        f"reanchor source {source.name}: {remote.ref} {old_head} -> {upstream} {new_head}",
    )


def advertised_refs(url: str, *patterns: str, cwd: Path | None = None) -> set[str]:
    try:
        result = run_git_network(
            ["git", "ls-remote", "--refs", "--", url, *patterns], cwd=cwd
        )
    except subprocess.CalledProcessError as exc:
        fail(
            f"could not read remote refs for {display_remote_url(url)}: git exited {exc.returncode}"
        )
    if result is None:
        fail(f"no Git response for {display_remote_url(url)}")
    return {
        ref
        for line in result.stdout.splitlines()
        if (ref := line.partition("\t")[2]).startswith(("refs/heads/", "refs/tags/"))
    }


def _source_ref_kind(
    source: Source, remote: Remote, *, dry_run: bool
) -> tuple[str, Remote]:
    for kind in ("heads", "tags"):
        if remote.ref.startswith(f"refs/{kind}/"):
            return kind, replace(remote, ref=remote.ref.removeprefix(f"refs/{kind}/"))

    tag = f"refs/tags/{remote.ref}"
    branch = f"refs/heads/{remote.ref}"
    if dry_run:
        local_tag = git_ok(
            ["git", "show-ref", "--verify", "--quiet", tag], cwd=source.path
        )
        tracked_branch = local_tag and git_ok(
            ["git", "show-ref", "--verify", "--quiet", remote_tracking_ref(remote)],
            cwd=source.path,
        )
        return ("tags" if local_tag and not tracked_branch else "heads"), remote

    refs = advertised_refs(remote.url, branch, tag, cwd=source.path)
    if branch in refs:
        return "heads", remote
    if tag in refs:
        return "tags", remote
    raise SourceSyncError(f"remote ref does not exist: {remote.ref}")


def _fetch_tag(
    source: Source,
    remote: Remote,
    *,
    dry_run: bool,
    history_args: list[str],
    progress: Progress | None,
) -> None:
    tag = f"refs/tags/{remote.ref}"
    run_git_network(
        [
            "git",
            "fetch",
            "--no-tags",
            *history_args,
            remote.name,
            f"{tag}:{tag}",
        ],
        cwd=source.path,
        dry_run=dry_run,
        progress=progress,
    )


def _first_qualified_checkout(
    source: Source,
    remote: Remote,
    *,
    dry_run: bool,
    depth: int | None,
    progress: Progress | None,
) -> None:
    kind, remote = _source_ref_kind(source, remote, dry_run=dry_run)
    if not dry_run:
        source.path.parent.mkdir(parents=True, exist_ok=True)
    # Stage only the initial fetch. Never inspect/delete a destination to guess
    # whether its Git metadata or working files belong to this invocation.
    staging = (
        nullcontext(str(source.path))
        if dry_run
        else tempfile.TemporaryDirectory(dir=source.path.parent, prefix=".hgc-fetch-")
    )
    with staging as directory:
        staged = replace(source, path=Path(directory))
        run(["git", "init", str(staged.path)], dry_run=dry_run, progress=progress)
        run(
            ["git", "remote", "add", remote.name, remote.url],
            cwd=staged.path,
            dry_run=dry_run,
            progress=progress,
        )
        if kind == "tags":
            _fetch_tag(
                staged,
                remote,
                dry_run=dry_run,
                history_args=transfer_args(depth),
                progress=progress,
            )
            checkout = ["git", "checkout", "--detach", f"refs/tags/{remote.ref}"]
        else:
            fetch_remote_branch(
                staged,
                remote,
                dry_run=dry_run,
                history_args=transfer_args(depth),
                progress=progress,
            )
            checkout = [
                "git",
                "checkout",
                "-b",
                remote.ref,
                "--track",
                remote_tracking_name(remote),
            ]
        if not dry_run:
            source.path.mkdir()  # Claim a fresh destination; never replace a concurrent checkout.
            (staged.path / ".git").rename(source.path / ".git")
    run(checkout, cwd=source.path, dry_run=dry_run, progress=progress)


def checkout_has_remote(path: Path, remote: Remote) -> bool:
    if not path.is_dir():
        fail(f"checkout path is not a directory: {path}")
    root = git_process(["git", "rev-parse", "--show-toplevel"], cwd=path)
    if root.returncode != 0:
        fail(f"remote-bound source exists but is not a git repo: {path}")
    if Path(root.stdout.rstrip("\r\n")).resolve() != path.resolve():
        fail(f"remote-bound source is inside a different git checkout: {path}")
    # Read the stored URL, not the transport rewritten by Git's insteadOf rules.
    key = f"remote.{remote.name}.url"
    current = git_process(
        ["git", "config", "--local", "--null", "--get-all", key], cwd=path
    )
    if current.returncode == 1:
        return False
    if current.returncode:
        fail(
            f"could not read Git remote {remote.name} in {path}: {current.stderr.strip()}"
        )
    urls = current.stdout.removesuffix("\0").split("\0")
    if len(urls) != 1:
        fail(
            f"checkout at {path} has multiple URLs for remote {remote.name}; inspect 'git config --get-all {key}' and configure a single fetch URL"
        )
    current_url = urls[0]
    if is_local_git_address(current_url):
        current_url = str(expand_path(current_url, path).resolve())
    if remote_identity(current_url) != remote_identity(remote.url):
        fail(
            f"checkout at {path} has fetch URL {display_remote_url(current_url)!r} for remote {remote.name}, "
            f"but the registered URL is {display_remote_url(remote.url)!r}; it will not be retargeted. "
            "Verify the URL and transport before using git remote set-url."
        )
    return True


def sync_source(
    source: Source,
    *,
    dry_run: bool,
    depth: int | None = None,
    reanchor: bool = False,
    progress: Progress | None = None,
    on_ready: Callable[[], None] | None = None,
) -> None:
    remote = source.remote
    if remote is None:
        require_source_path(source)
        return
    exists = source.path.exists()
    if not exists:
        # Enforce containment at first checkout, not when reading a registry.
        parts = Path(source.name).parts
        base = source.path.parents[len(parts) - 1]
        if source.path.resolve() != base.resolve() / source.name:
            fail(
                f"checkout path for {source.name} redirects to a different location: {source.path}"
            )
    has_remote = exists and checkout_has_remote(source.path, remote)
    # Publish a new registration only after checking ownership, before Git can write.
    if on_ready is not None:
        on_ready()
    if exists:
        if dry_run and not remote.ref.startswith(("refs/heads/", "refs/tags/")):
            emit_event(
                progress,
                f"Would resolve {remote.ref!r} on the remote; preview uses local refs",
            )
        kind, remote = _source_ref_kind(source, remote, dry_run=dry_run)
        if not has_remote:
            run(
                ["git", "remote", "add", remote.name, remote.url],
                cwd=source.path,
                dry_run=dry_run,
                progress=progress,
            )
        history_args = transfer_args(depth, source.path)
        if "--unshallow" in history_args:
            action = "Would download" if dry_run else "Downloading"
            emit_event(
                progress,
                f"{action} full history for shallow checkout {source.name}; "
                "use --depth N or defaults.depth to keep history shallow.",
            )
        if kind == "tags":
            _fetch_tag(
                source,
                remote,
                dry_run=dry_run,
                history_args=history_args,
                progress=progress,
            )
            run(
                ["git", "checkout", "--detach", f"refs/tags/{remote.ref}"],
                cwd=source.path,
                dry_run=dry_run,
                progress=progress,
            )
            return
        fetch_remote_branch(
            source,
            remote,
            dry_run=dry_run,
            history_args=history_args,
            progress=progress,
        )
        if not dry_run:
            remote_branch = remote_tracking_ref(remote)
            local_branch = f"refs/heads/{remote.ref}"
            if git_ok(["git", "rev-parse", "--verify", local_branch], cwd=source.path):
                run(
                    ["git", "switch", "--no-guess", remote.ref],
                    cwd=source.path,
                    dry_run=False,
                    progress=progress,
                )
                try:
                    ensure_fast_forwardable(source, remote, progress=progress)
                except SourceCannotFastForwardError:
                    if not reanchor:
                        raise
                    reanchor_source_branch(source, remote, progress=progress)
                else:
                    run(
                        ["git", "merge", "--ff-only", remote_tracking_name(remote)],
                        cwd=source.path,
                        dry_run=False,
                        progress=progress,
                    )
            elif git_ok(
                ["git", "rev-parse", "--verify", remote_branch], cwd=source.path
            ):
                run(
                    [
                        "git",
                        "checkout",
                        "-b",
                        remote.ref,
                        "--track",
                        f"{remote.name}/{remote.ref}",
                    ],
                    cwd=source.path,
                    dry_run=False,
                    progress=progress,
                )
            else:
                run(
                    ["git", "checkout", remote.ref],
                    cwd=source.path,
                    dry_run=False,
                    progress=progress,
                )
        else:
            run(
                ["git", "checkout", remote.ref],
                cwd=source.path,
                dry_run=True,
                progress=progress,
            )
            if reanchor:
                emit_event(
                    progress,
                    f"Would reanchor source {source.name} to {remote_tracking_name(remote)} "
                    "only if the fetched history cannot fast-forward and the checkout is clean",
                )
        return

    if remote.ref.startswith(("refs/heads/", "refs/tags/")):
        _first_qualified_checkout(
            source, remote, dry_run=dry_run, depth=depth, progress=progress
        )
        return
    run_git_network(
        [
            "git",
            "clone",
            "--origin",
            remote.name,
            "--branch",
            remote.ref,
            *transfer_args(depth),
            remote.url,
            str(source.path),
        ],
        dry_run=dry_run,
        progress=progress,
    )


def source_path_warning(source: Source) -> str | None:
    if not source.path.exists():
        if source.remote:
            command = shlex.join(["hgc", "source", "sync", source.name])
            return f"source {source.name} is not synced: {source.path}; run: {command}"
        return f"missing local source {source.name}: {source.path}"
    if not source.path.is_dir():
        return f"source {source.name} is not a directory: {source.path}"
    return None


def require_source_path(source: Source) -> None:
    if not source.path.exists():
        if source.remote is None:
            fail(f"local source path does not exist: {source.path}")
        raise SourceNotReadyError(
            f"source path does not exist: {source.path}", (source.name,)
        )
    if not source.path.is_dir():
        fail(f"source path is not a directory: {source.path}")

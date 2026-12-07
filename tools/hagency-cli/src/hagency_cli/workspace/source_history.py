"""Read a checkout's history without implicitly downloading missing objects."""

from __future__ import annotations

import os
import subprocess
import tempfile
from dataclasses import dataclass
from pathlib import Path, PurePosixPath

from hagency_cli.workspace.errors import WorkspaceError, display_remote_url
from hagency_cli.workspace.git import git_process
from hagency_cli.workspace.sources import Source, run_git_network


def _offline(cwd: Path, *args: str):
    return git_process(
        ["git", "--literal-pathspecs", *args],
        cwd=cwd,
        env={**os.environ, "GIT_NO_LAZY_FETCH": "1", "GIT_ALLOW_PROTOCOL": ""},
        encoding="utf-8",
        errors="surrogateescape",
    )


def _last_sync(directory: Path, common: Path) -> float | None:
    try:
        fetched = (directory / "FETCH_HEAD").stat()
        if fetched.st_size:
            return fetched.st_mtime
    except FileNotFoundError:
        pass
    # A clone need not write FETCH_HEAD. Its initial HEAD reflog entry records
    # the actual event; neither HEAD nor packed-refs mtimes identify a fetch.
    try:
        with (common / "logs/HEAD").open("rb") as log:
            identity, _, action = log.readline().partition(b"\t")
        if action.startswith(b"clone: from "):
            return float(int(identity.rsplit(b" ", 2)[-2]))
    except (FileNotFoundError, IndexError, ValueError):
        pass
    return None


def marker_was_renamed(source: Source, old: str, new: str) -> bool:
    """Verify an exact Git rename; a shared directory name is not evidence."""
    before, after = (
        str(PurePosixPath(selector) / "SKILL.md") for selector in (old, new)
    )
    last = _offline(
        source.path,
        "--git-dir=.git",
        "log",
        "-1",
        "--no-renames",
        "--format=%H %P",
        "--",
        before,
    )
    commits = last.stdout.split()
    if last.returncode or len(commits) != 2:
        return False
    commit, parent = commits
    # Resolve rename pairs across the commit. Restricting the diff to these
    # two names could pair unrelated identical blobs by hiding the real move.
    change = _offline(
        source.path,
        "--git-dir=.git",
        "diff-tree",
        "-r",
        "-z",
        "--no-commit-id",
        "--name-status",
        "--find-renames=100%",
        "--diff-filter=R",
        parent,
        commit,
    )
    if change.returncode:
        return False
    fields = change.stdout.rstrip("\0").split("\0")
    return any(
        fields[i : i + 3] == ["R100", before, after] for i in range(0, len(fields), 3)
    )


@dataclass(frozen=True)
class GitPathTimestamp:
    timestamp: float | None = None
    shallow_bounded: bool = False


@dataclass(frozen=True)
class SourceHistory:
    git_dir: Path
    common_dir: Path
    shallow: frozenset[str]
    synced_at: float | None

    @classmethod
    def read(cls, source: Source) -> SourceHistory:
        directory = source.path / ".git"
        if directory.is_dir():
            common = directory
        else:
            paths = _offline(
                source.path,
                "rev-parse",
                "--path-format=absolute",
                "--git-dir",
                "--git-common-dir",
            )
            if paths.returncode or not directory.is_file():
                raise WorkspaceError(f"not a Git checkout: {source.path}")
            directory, common = map(Path, paths.stdout.splitlines())
        boundary = common / "shallow"
        shallow = (
            frozenset(boundary.read_text("ascii").splitlines())
            if boundary.is_file()
            else frozenset()
        )
        return cls(directory, common, shallow, _last_sync(directory, common))

    def updated(self, source: Source, selector: str) -> GitPathTimestamp:
        result = _offline(
            source.path,
            f"--git-dir={self.git_dir}",
            "-c",
            "log.follow=false",
            "log",
            "-1",
            "--no-renames",
            "--format=%H%x09%ct",
            "--",
            selector,
        )
        if result.returncode:
            raise WorkspaceError(
                f"cannot read local Git history for {source.name}:{selector}"
            )
        if not result.stdout.strip():
            return GitPathTimestamp()
        commit, timestamp = result.stdout.strip().split("\t")
        return GitPathTimestamp(
            float(timestamp), selector not in ("", ".") and commit in self.shallow
        )

    def recent_updates(
        self, source: Source, selectors: set[str]
    ) -> dict[str, GitPathTimestamp]:
        """Resolve recent dates together; leave older or ambiguous histories to `updated`."""
        pending = {
            path
            for path in selectors
            if path not in ("", ".") and "\n" not in path and "\r" not in path
        }
        if len(pending) < 4:
            return {}
        result = _offline(
            source.path,
            f"--git-dir={self.git_dir}",
            "-c",
            "log.follow=false",
            "log",
            "--first-parent",
            "--full-history",
            "--sparse",
            "--diff-merges=first-parent",
            "--max-count=64",
            "--root",
            "--no-renames",
            "--no-show-signature",
            "--no-notes",
            "--format=%x00%H%x09%ct%x09%P",
            "--name-only",
            "-z",
            "--",
            *sorted(pending),
        )
        if result.returncode:
            return {}
        dates = {}
        # Empty NUL fields delimit commits; Git file names cannot be empty.
        for record in result.stdout.removeprefix("\0").split("\0\0"):
            header, _, paths = record.partition("\0")
            if not header:
                continue
            commit, timestamp, parents = header.split("\t")
            merge = " " in parents
            for path in paths.removeprefix("\n").rstrip("\0").split("\0"):
                while path:
                    if path in pending:
                        pending.remove(path)
                        # Unchanged from parent 1: Git's path-limited log follows
                        # that parent. Changed at a merge: it might follow another
                        # parent or select the merge itself; never guess the date.
                        if not merge:
                            dates[path] = GitPathTimestamp(
                                float(timestamp), commit in self.shallow
                            )
                    path = path.rpartition("/")[0]
            if not pending:
                break
        return dates


def _compare(repo: Path, head: str, tip: str) -> str:
    for ancestor, descendant, state in ((head, tip, "behind"), (tip, head, "ahead")):
        result = _offline(repo, "merge-base", "--is-ancestor", ancestor, descendant)
        if result.returncode == 0:
            return state
        if result.returncode != 1:
            return "remote-error"
    return "diverged"


def inspect_remote_status(source: Source, history: SourceHistory) -> tuple[str, str]:
    remote = source.remote
    assert remote is not None
    url = display_remote_url(remote.url)
    refs = (
        [remote.ref]
        if remote.ref.startswith("refs/")
        else [
            f"refs/heads/{remote.ref}",
            f"refs/tags/{remote.ref}",
        ]
    )
    patterns = [*refs, *(r + "^{}" for r in refs if r.startswith("refs/tags/"))]
    try:
        response = run_git_network(
            ["git", "ls-remote", "--", remote.url, *patterns], cwd=source.path
        )
        advertised = {
            ref: sha
            for sha, ref in (s.split("\t") for s in response.stdout.splitlines())
        }
        ref = next((r for r in refs if r in advertised), None)
        if ref is None:
            return "remote-missing", f"{remote.ref} is not advertised by {url}"
        tip = advertised.get(ref + "^{}", advertised[ref])
        current = _offline(source.path, "rev-parse", "--verify", "HEAD")
        if current.returncode:
            return "remote-error", f"cannot resolve HEAD in {source.path}"
        head = current.stdout.strip()
        if tip == head:
            return "up-to-date", ""
        state = _compare(source.path, head, tip)
        if state == "remote-error" or (history.shallow and state == "diverged"):
            # ls-remote only advertises tips. Compare unseen ancestry in a
            # disposable commit-only repository, never updating the checkout.
            with tempfile.TemporaryDirectory(prefix="hgc-check-") as tmp:
                repo = Path(tmp)
                git_process(["git", "init", "--bare", "-q"], cwd=repo, check=True)
                (repo / "objects/info/alternates").write_bytes(
                    os.fsencode((history.common_dir / "objects").as_posix()) + b"\n"
                )
                run_git_network(
                    [
                        "git",
                        "fetch",
                        "--filter=tree:0",
                        "--no-tags",
                        "--",
                        remote.url,
                        tip,
                    ],
                    cwd=repo,
                )
                state = _compare(repo, head, tip)
        return state, f"local {head[:12]}, {remote.ref} at {url}: {tip[:12]}"
    except (OSError, ValueError, WorkspaceError, subprocess.SubprocessError):
        return "remote-error", f"could not compare {remote.ref} at {url}"

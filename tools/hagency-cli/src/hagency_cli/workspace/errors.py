from __future__ import annotations

import re
import subprocess
from typing import Never
from urllib.parse import urlsplit, urlunsplit


class WorkspaceError(RuntimeError):
    """A workspace operation could not be completed."""


class GitCommandError(WorkspaceError):
    """Git could not start or exceeded its execution deadline."""


def fail(message: str) -> Never:
    raise WorkspaceError(message)


def display_remote_url(url: str) -> str:
    """Show the repository address without user info or query credentials."""
    if "://" not in url:
        return url
    try:
        parsed = urlsplit(url)
    except ValueError:
        return "<invalid URL>"
    return urlunsplit(
        (parsed.scheme, parsed.netloc.rsplit("@", 1)[-1], parsed.path, "", "")
    )


def redact_git_text(text: str) -> str:
    return re.sub(
        r"""(?:https?|ssh|git|file)://[^\s"']+""",
        lambda m: display_remote_url(m[0]),
        text,
    )


def format_called_process_error(error: subprocess.CalledProcessError) -> str:
    cmd = error.cmd
    if isinstance(cmd, list | tuple):
        rendered_cmd = " ".join(redact_git_text(str(part)) for part in cmd)
    else:
        rendered_cmd = redact_git_text(str(cmd))
    details = redact_git_text((error.stderr or error.output or "").strip())
    if details:
        return f"command failed with exit {error.returncode}: {rendered_cmd}: {details}"
    return f"command failed with exit {error.returncode}: {rendered_cmd}"


class SkillReferenceError(WorkspaceError):
    def __init__(self, reference: str, references: tuple[str, ...]):
        self.reference = reference
        self.references = references
        self.message = f"skill name {reference!r} is ambiguous. Choose one:"
        super().__init__(self.message + "\n" + "\n".join(references))


class SkillNameConflictError(WorkspaceError):
    """More than one source directory would use the same installation name."""


class SkillSymlinkError(WorkspaceError):
    def __init__(self, message: str, *, windows: bool):
        self.windows = windows
        super().__init__(message)


class SourceNotReadyError(WorkspaceError):
    def __init__(self, message: str, sources: tuple[str, ...]):
        self.sources = sources
        super().__init__(message)


class SourceBatchError(WorkspaceError):
    def __init__(self, failed: tuple[str, ...], reanchor: tuple[str, ...]):
        self.failed = failed
        self.reanchor = reanchor
        super().__init__(f"source sync failed for: {', '.join(failed)}")

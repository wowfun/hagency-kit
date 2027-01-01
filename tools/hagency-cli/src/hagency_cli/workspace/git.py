from __future__ import annotations

import os
import shlex
import subprocess
from pathlib import Path

from hagency_cli.workspace import git_transfer
from hagency_cli.workspace.errors import (
    GitCommandError,
    display_remote_url,
    redact_git_text,
)
from hagency_cli.workspace.events import Progress, emit_event

GIT_COMMAND_TIMEOUT = 300.0


def _is_transfer(cmd: list[str]) -> bool:
    return cmd[:2] in (["git", "fetch"], ["git", "clone"])


def _display_command(cmd: list[str]) -> str:
    return shlex.join(display_remote_url(part) for part in cmd)


def _shallow_lock(cmd: list[str], cwd: Path | None) -> Path | None:
    if cmd[:2] == ["git", "clone"]:
        cwd = (cwd or Path.cwd()) / cmd[-1]
    if cwd is None:
        return None
    git_dir = cwd / ".git"
    if not git_dir.exists():
        return None
    try:
        if (
            git_dir.is_dir()
            and not (git_dir / "commondir").exists()
            and not any(
                os.environ.get(key)
                for key in ("GIT_DIR", "GIT_COMMON_DIR", "GIT_SHALLOW_FILE")
            )
        ):
            return git_dir.resolve() / "shallow.lock"
        result = subprocess.run(
            ["git", "rev-parse", "--path-format=absolute", "--git-path", "shallow"],
            cwd=cwd,
            capture_output=True,
            timeout=5,
        )
    except (OSError, subprocess.TimeoutExpired):
        return None
    if result.returncode or not result.stdout.strip():
        return None
    return Path(os.fsdecode(result.stdout.rstrip(b"\r\n")) + ".lock")


def _lock_hint(lock: Path) -> str:
    return (
        f"Git shallow lock: {lock}. Wait for other Git operations in this repository "
        "to finish. Only if an operation was interrupted and the lock remains, "
        "rename that lock and retry."
    )


def _reported_shallow_lock(cmd: list[str], cwd: Path | None, stderr: str) -> Path | None:
    prefix = "fatal: Unable to create '"
    for line in stderr.splitlines():
        message = line.removesuffix(".")
        if message.startswith(prefix) and message.endswith("shallow.lock': File exists"):
            path = message.removeprefix(prefix).removesuffix("': File exists")
            lock = _shallow_lock(cmd, cwd)
            if lock == Path(path):
                return lock
    return None


def _remaining_lock_hint(cmd: list[str], cwd: Path | None) -> str | None:
    if _is_transfer(cmd):
        lock = _shallow_lock(cmd, cwd)
        if lock and lock.exists():
            return _lock_hint(lock)
    return None


_HEADLESS_PROMPT_MARKERS = (
    "terminal prompts disabled",
    "could not read username",
    "could not read password",
    "ssh_askpass",
    "read_passphrase",
    "host key verification failed",
    "incorrect passphrase supplied to decrypt private key",
)


def _headless_prompt_error(cmd: list[str], stderr: str) -> str | None:
    lowered = stderr.lower()
    if not any(marker in lowered for marker in _HEADLESS_PROMPT_MARKERS):
        return None
    detail = redact_git_text(stderr.strip())
    msg = (
        f"no non-interactive credential source configured for headless Windows Git transfer: "
        f"{_display_command(cmd)}. Configure Git Credential Manager, GIT_ASKPASS / SSH_ASKPASS, "
        "or preloaded SSH keys and known_hosts."
    )
    return f"{msg}\n{detail}" if detail else msg


def git_process(
    cmd: list[str],
    *,
    cwd: Path | None = None,
    check: bool = False,
    timeout: float = GIT_COMMAND_TIMEOUT,
    env: dict[str, str] | None = None,
    encoding: str | None = None,
    errors: str | None = None,
) -> subprocess.CompletedProcess[str]:
    """Run a bounded Git command while keeping subprocess output off the terminal."""
    try:
        if _is_transfer(cmd):
            result = git_transfer.run_transfer(cmd, cwd=cwd, timeout=timeout, env=env)
            if check:
                result.check_returncode()
            return result
        return subprocess.run(
            cmd,
            cwd=cwd,
            check=check,
            text=True,
            capture_output=True,
            timeout=timeout,
            env=env,
            encoding=encoding,
            errors=errors,
        )
    except subprocess.CalledProcessError as exc:
        if cmd[:2] == ["git", "fetch"]:
            lock = _reported_shallow_lock(cmd, cwd, exc.stderr or "")
            if lock:
                raise GitCommandError(_lock_hint(lock)) from exc
        if os.name == "nt" and _is_transfer(cmd):
            prompt_err = _headless_prompt_error(cmd, exc.stderr or "")
            if prompt_err:
                raise GitCommandError(prompt_err) from exc
        raise
    except subprocess.TimeoutExpired as exc:
        message = f"command timed out after {timeout:g}s: {_display_command(cmd)}"
        if hint := _remaining_lock_hint(cmd, cwd):
            message += "\n" + hint
        raise GitCommandError(message) from exc
    except OSError as exc:
        raise GitCommandError(f"could not run {_display_command(cmd)}: {exc}") from exc


def run(
    cmd: list[str],
    *,
    cwd: Path | None = None,
    dry_run: bool = False,
    progress: Progress | None = None,
    timeout: float = GIT_COMMAND_TIMEOUT,
) -> subprocess.CompletedProcess[str] | None:
    if cwd:
        emit_event(progress, f"+ cwd: {cwd}")
    emit_event(progress, "+ cmd: " + _display_command(cmd))
    if dry_run:
        return None
    try:
        result = git_process(cmd, cwd=cwd, check=True, timeout=timeout)
    except KeyboardInterrupt:
        if hint := _remaining_lock_hint(cmd, cwd):
            emit_event(progress, hint, severity="warning")
        raise
    if result.stdout:
        emit_event(progress, redact_git_text(result.stdout.rstrip()))
    if result.stderr:
        emit_event(progress, redact_git_text(result.stderr.rstrip()), error=True)
    return result


def git_ok(cmd: list[str], *, cwd: Path) -> bool:
    return git_process(cmd, cwd=cwd).returncode == 0

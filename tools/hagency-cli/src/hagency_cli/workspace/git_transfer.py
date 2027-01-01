"""Interrupt only this transfer and give Git time to roll back its lockfiles."""

from __future__ import annotations

import os
import signal
import subprocess
import sys
import time
from collections.abc import Mapping
from contextlib import contextmanager, suppress
from pathlib import Path

GRACE_SECONDS = 3.0


def headless_transfer_env(base_env: Mapping[str, str]) -> dict[str, str]:
    """Prevent Git and OpenSSH from blocking on an invisible console while preserving GUI helpers."""
    merged = dict(base_env)
    merged["GIT_TERMINAL_PROMPT"] = "0"
    merged.setdefault("GCM_GUI_PROMPT", "true")
    ssh_askpass = merged.get("SSH_ASKPASS") or merged.get("GIT_ASKPASS") or ""
    if ssh_askpass:
        merged["SSH_ASKPASS"] = ssh_askpass
        if merged.get("SSH_ASKPASS_REQUIRE") != "never":
            merged["SSH_ASKPASS_REQUIRE"] = "force"
    else:
        merged["SSH_ASKPASS"] = ""
        merged["SSH_ASKPASS_REQUIRE"] = "force"
    return merged


@contextmanager
def _posix_group(cmd, options):
    from hagency_cli._posix_git import foreground_terminal, terminal_group

    fd = foreground_terminal()
    if fd is not None:
        try:
            with terminal_group(fd, cmd, options) as group:
                yield group
        finally:
            os.close(fd)
        return

    with subprocess.Popen(cmd, start_new_session=True, **options) as child:

        def send(sig):
            if child.returncode is None:
                with suppress(ProcessLookupError):
                    os.killpg(child.pid, sig)

        def interrupt(grace):
            send(signal.SIGINT)
            # Leave the leader unreaped until escalation: its PID still names
            # our group even if Git exits before its helpers finish cleaning up.
            if child.returncode is None:
                time.sleep(grace)

        yield child, interrupt, lambda: send(signal.SIGKILL)


def _communicate(child, timeout):
    if os.name != "nt" or sys.version_info >= (3, 14):
        return child.communicate(timeout=timeout)
    # Windows lock acquisition became signal-interruptible in Python 3.14.
    # Earlier Thread.join calls can defer Ctrl+C for the entire Git timeout.
    deadline = time.monotonic() + timeout
    while (remaining := deadline - time.monotonic()) > 0:
        try:
            return child.communicate(timeout=min(0.25, remaining))
        except subprocess.TimeoutExpired:
            continue
    raise subprocess.TimeoutExpired(child.args, timeout)


def run_transfer(
    cmd: list[str],
    *,
    cwd: Path | None,
    timeout: float,
    env: dict[str, str] | None = None,
) -> subprocess.CompletedProcess[str]:
    if os.name == "nt":
        from hagency_cli._windows_git import transfer_group
    else:
        transfer_group = _posix_group

    base_env = os.environ if env is None else env
    transfer_env = (
        headless_transfer_env(base_env) if os.name == "nt" else dict(base_env)
    )
    options = {
        "cwd": cwd,
        "stdout": subprocess.PIPE,
        "stderr": subprocess.PIPE,
        "encoding": "utf-8",
        "errors": "replace",
        # Git has no structured error code for a lock collision.
        "env": {**transfer_env, "LC_ALL": "C", "LANGUAGE": "C"},
    }
    with transfer_group(cmd, options) as (child, interrupt, kill):
        try:
            stdout, stderr = _communicate(child, timeout)
        except (subprocess.TimeoutExpired, KeyboardInterrupt):
            try:
                interrupt(GRACE_SECONDS)
            except (OSError, subprocess.TimeoutExpired):
                pass
            finally:
                # Also stop helpers that outlived the command.
                kill()
                child.wait()
            raise
    return subprocess.CompletedProcess(cmd, child.returncode, stdout, stderr)

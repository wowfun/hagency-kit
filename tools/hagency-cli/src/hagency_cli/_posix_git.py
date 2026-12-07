"""Give an interactive transfer the terminal without signalling the caller's job."""

from __future__ import annotations

import errno
import os
import signal
import subprocess
import sys
from contextlib import contextmanager, suppress
from pathlib import Path
from threading import current_thread, main_thread


def foreground_terminal() -> int | None:
    # Git/SSH open /dev/tty even when stdin is a pipe.
    try:
        fd = os.open("/dev/tty", os.O_RDWR | os.O_NOCTTY)
    except OSError:
        return None
    try:
        if os.tcgetpgrp(fd) == os.getpgrp():
            return fd
    except OSError:
        pass
    os.close(fd)
    return None


def _give_terminal(fd: int, group: int) -> None:
    # Restoring the terminal is itself a background terminal operation.
    old = signal.pthread_sigmask(signal.SIG_BLOCK, {signal.SIGTTOU})
    try:
        os.tcsetpgrp(fd, group)
    finally:
        signal.pthread_sigmask(signal.SIG_SETMASK, old)


@contextmanager
def terminal_group(fd, cmd, options):
    owner = os.getpgrp()
    # A terminal sends keyboard signals only to its foreground group. Keep a
    # relay in Git's group so Ctrl+C also cancels hgc's batch, even if a Git
    # helper ignores the signal or keeps an output pipe open after Git exits.
    with subprocess.Popen(
        [sys.executable, "-I", "-S", str(Path(__file__).resolve()), str(os.getpid())],
        process_group=0,
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
    ) as relay:
        if relay.stdout.read(1) != b"+":
            raise OSError("could not start Git terminal signal relay")

        def send(sig):
            # The relay is our unreaped group leader until this context exits.
            with suppress(ProcessLookupError):
                os.killpg(relay.pid, sig)

        previous = signal.getsignal(signal.SIGCONT)

        def resume(signum, frame):
            if os.tcgetpgrp(fd) == owner:
                _give_terminal(fd, relay.pid)
            send(signal.SIGCONT)
            if callable(previous):
                previous(signum, frame)

        manage_resume = previous is not None and current_thread() is main_thread()
        if manage_resume:
            signal.signal(signal.SIGCONT, resume)
        try:
            if os.tcgetpgrp(fd) != owner:
                raise OSError("terminal foreground changed before starting Git")
            _give_terminal(fd, relay.pid)
            with subprocess.Popen(cmd, process_group=relay.pid, **options) as child:

                def interrupt(grace):
                    # A programmatic timeout must not relay a keyboard interrupt.
                    send(signal.SIGTERM)
                    child.communicate(timeout=grace)

                try:
                    yield child, interrupt, lambda: send(signal.SIGKILL)
                except BaseException:
                    if child.returncode is None:
                        send(signal.SIGKILL)
                    raise
        finally:
            try:
                if os.tcgetpgrp(fd) == relay.pid:
                    _give_terminal(fd, owner)
            except OSError as exc:
                if exc.errno not in (errno.ENOTTY, errno.ENXIO, errno.EIO):
                    raise
            finally:
                if manage_resume:
                    signal.signal(signal.SIGCONT, previous)
                relay.stdin.close()


def _relay(parent: int) -> None:
    def forward(signum, _frame):
        if os.getppid() == parent:
            os.kill(parent, signum)

    signal.signal(signal.SIGINT, forward)
    signal.signal(signal.SIGTSTP, forward)
    signal.signal(signal.SIGTTIN, forward)
    signal.signal(signal.SIGTTOU, forward)
    signal.signal(signal.SIGQUIT, forward)
    os.write(1, b"+")
    os.read(0, 1)


if __name__ == "__main__":
    _relay(int(sys.argv[1]))

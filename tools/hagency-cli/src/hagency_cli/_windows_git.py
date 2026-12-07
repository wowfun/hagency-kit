"""Private console and Job Object for one Git transfer on Windows."""

from __future__ import annotations

import ctypes
import errno
import msvcrt
import os
import shutil
import signal
import subprocess
import sys
from contextlib import ExitStack, contextmanager
from ctypes import wintypes
from pathlib import Path
from threading import Thread

kernel = ctypes.WinDLL("kernel32", use_last_error=True)


def _api(name, result, *arguments):
    function = getattr(kernel, name)
    function.restype = result
    function.argtypes = arguments
    return function


HANDLE = wintypes.HANDLE
BOOL = wintypes.BOOL
create_job = _api("CreateJobObjectW", HANDLE, ctypes.c_void_p, wintypes.LPCWSTR)
assign_job = _api("AssignProcessToJobObject", BOOL, HANDLE, HANDLE)
terminate_job = _api("TerminateJobObject", BOOL, HANDLE, wintypes.UINT)
close_handle = _api("CloseHandle", BOOL, HANDLE)
console_ctrl_handler = _api("SetConsoleCtrlHandler", BOOL, ctypes.c_void_p, BOOL)
SW_SHOWMINNOACTIVE = 7


def _checked(result):
    if not result:
        raise ctypes.WinError(ctypes.get_last_error())
    return result


@contextmanager
def transfer_group(cmd, options):
    # Resolve Git in the caller, not in the checkout where the host will start.
    executable = shutil.which(cmd[0])
    if executable is None:
        raise FileNotFoundError(errno.ENOENT, os.strerror(errno.ENOENT), cmd[0])

    with ExitStack() as stack:
        job = _checked(create_job(None, None))
        stack.callback(close_handle, job)
        reader, writer = os.pipe()
        stop = stack.enter_context(os.fdopen(writer, "wb"))
        control = stack.enter_context(os.fdopen(reader, "rb"))
        read_handle = msvcrt.get_osfhandle(reader)
        handles = [job, read_handle]
        startup = subprocess.STARTUPINFO(lpAttributeList={"handle_list": handles})
        startup.dwFlags |= subprocess.STARTF_USESHOWWINDOW
        # Leave a reachable console for interactive Git/SSH credential prompts.
        if sys.stdin and sys.stdin.isatty():
            startup.wShowWindow = SW_SHOWMINNOACTIVE
        host = [
            sys._base_executable, "-I", "-S", str(Path(__file__).resolve()),
            str(job), str(read_handle), os.path.abspath(executable), *cmd[1:],
        ]
        for handle in handles:
            os.set_handle_inheritable(handle, True)
        try:
            child = stack.enter_context(
                subprocess.Popen(
                    host, creationflags=subprocess.CREATE_NEW_CONSOLE, startupinfo=startup, **options
                )
            )
        finally:
            for handle in handles:
                os.set_handle_inheritable(handle, False)
        control.close()

        def interrupt(grace):
            stop.close()
            child.communicate(timeout=grace)

        def kill():
            # The host may not have joined the job yet if interrupted at startup.
            child.kill()
            _checked(terminate_job(job, 1))

        yield child, interrupt, kill


def _host(job: int, read_handle: int, cmd: list[str]) -> int:
    # Join before launching Git: even a helper spawned immediately belongs to us.
    _checked(assign_job(job, HANDLE(-1)))  # GetCurrentProcess pseudo-handle
    close_handle(job)
    os.set_handle_inheritable(read_handle, False)
    reader = msvcrt.open_osfhandle(read_handle, os.O_RDONLY)
    # Launchers using CREATE_NEW_PROCESS_GROUP can pass down "ignore Ctrl+C",
    # even when a descendant starts in its own console.
    _checked(console_ctrl_handler(None, False))
    signal.signal(signal.SIGINT, lambda *_: None)

    def interrupt():
        # EOF on cancellation or if the parent disappears.
        try:
            os.read(reader, 1)
        finally:
            os.close(reader)
        # Git for Windows handles CTRL_C_EVENT, not CTRL_BREAK_EVENT.
        # Group zero is safe because only this transfer shares the console.
        os.kill(0, signal.CTRL_C_EVENT)

    with subprocess.Popen(cmd) as git:
        Thread(target=interrupt, daemon=True).start()
        return git.wait()


if __name__ == "__main__":
    raise SystemExit(_host(int(sys.argv[1]), int(sys.argv[2]), sys.argv[3:]))

"""Drive real Git through a controlling terminal without contacting an SSH server."""

from __future__ import annotations

import errno
import os
import shlex
import signal
import subprocess
import sys
import tempfile
import time
import unittest
from pathlib import Path


@unittest.skipIf(os.name == "nt", "POSIX controlling terminal")
class GitTerminalTests(unittest.TestCase):
    def terminal_clone(self, action):
        import pty
        import select

        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            repository = base / "origin.git"
            subprocess.run(["git", "init", "--bare", "-q", str(repository)], check=True)
            ssh = base / "ssh"
            trap = "trap '' INT TERM\n" if action != "answer" else ""
            ssh.write_text(
                "#!/bin/sh\n"
                f"{trap}"
                "exec 3<>/dev/tty || exit 1\n"
                "printf 'SSH confirmation? ' >&3\n"
                "read -r answer <&3 || exit 1\n"
                '[ "$answer" = yes ] || exit 1\n'
                f"exec git-upload-pack {shlex.quote(str(repository))}\n"
            )
            ssh.chmod(0o755)
            script = (
                "import os, sys, subprocess\n"
                "from hagency_cli.workspace.git_transfer import run_transfer\n"
                "try:\n"
                f"    result = run_transfer(['git','clone','ssh://example.invalid/test','checkout'], cwd=None, timeout={2 if action == 'timeout' else 15})\n"
                "    print(result.stderr, flush=True); code = result.returncode\n"
                "except KeyboardInterrupt:\n"
                "    code = 130\n"
                "except subprocess.TimeoutExpired:\n"
                "    code = 42\n"
                "assert os.tcgetpgrp(0) == os.getpgrp(), 'terminal was not restored'\n"
                "sys.exit(code)\n"
            )
            pid, master = pty.fork()
            if pid == 0:
                os.chdir(base)
                os.execve(
                    sys.executable,
                    [sys.executable, "-c", script],
                    {
                        **os.environ,
                        "GIT_SSH_COMMAND": shlex.quote(str(ssh)),
                        "GIT_SSH_VARIANT": "ssh",
                        "GIT_CONFIG_NOSYSTEM": "1",
                        "GIT_CONFIG_GLOBAL": os.devnull,
                        "PYTHONPATH": str(Path(__file__).resolve().parents[1] / "src"),
                    },
                )
            output = bytearray()
            sent = False
            try:
                deadline = time.monotonic() + 12
                while time.monotonic() < deadline:
                    if not select.select(
                        [master], [], [], max(0, deadline - time.monotonic())
                    )[0]:
                        self.fail(f"terminal clone did not finish: {output!r}")
                    try:
                        chunk = os.read(master, 4096)
                    except OSError as exc:
                        if exc.errno == errno.EIO:
                            break  # Linux returns EIO at the end of a PTY.
                        raise
                    if not chunk:
                        break
                    output.extend(chunk)
                    if not sent and b"SSH confirmation?" in output:
                        if action != "timeout":
                            os.write(
                                master, b"\x03" if action == "cancel" else b"yes\n"
                            )
                        sent = True
                else:
                    self.fail(f"terminal clone did not finish: {output!r}")
                self.assertTrue(sent, output)
            except BaseException:
                os.kill(pid, signal.SIGKILL)
                raise
            finally:
                os.close(master)
                _, status = os.waitpid(pid, 0)
            expected = {"answer": 0, "cancel": 130, "timeout": 42}
            self.assertEqual(
                os.waitstatus_to_exitcode(status), expected[action], output
            )
            if action == "answer":
                self.assertTrue((base / "checkout/.git").is_dir())

    def test_git_transport_can_read_a_terminal_prompt(self):
        self.terminal_clone("answer")

    def test_ctrl_c_at_prompt_cancels_and_restores_terminal(self):
        self.terminal_clone("cancel")

    def test_timeout_at_prompt_reclaims_helpers_and_restores_terminal(self):
        self.terminal_clone("timeout")


@unittest.skipUnless(
    os.name == "nt" and sys.version_info < (3, 14), "Windows before Python 3.14"
)
class WindowsPipeTests(unittest.TestCase):
    def test_communicate_enforces_one_deadline_across_reader_joins(self):
        from hagency_cli.workspace.git_transfer import _communicate

        with subprocess.Popen(
            [sys.executable, "-c", "import time; time.sleep(30)"],
            stdout=subprocess.PIPE,
            stderr=subprocess.PIPE,
        ) as child:
            try:
                with self.assertRaises(subprocess.TimeoutExpired) as error:
                    _communicate(child, 0.55)
                self.assertEqual(error.exception.timeout, 0.55)
                self.assertIsNone(child.poll())
            finally:
                child.kill()
                child.communicate(timeout=3)

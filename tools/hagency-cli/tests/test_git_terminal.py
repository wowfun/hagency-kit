"""Drive real Git through a controlling terminal without contacting an SSH server."""

from __future__ import annotations

import errno
import json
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

    def test_headless_transfer_env_fails_fast_on_unassisted_prompts_and_honors_askpass(self):
        import pty
        from hagency_cli.workspace.git import _headless_prompt_error
        from hagency_cli.workspace.git_transfer import headless_transfer_env

        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            key = base / "id_ed25519"
            subprocess.run(
                ["ssh-keygen", "-q", "-t", "ed25519", "-N", "secretpass", "-f", str(key)],
                check=True,
            )

            # 1. Without ASKPASS, OpenSSH inside a real controlling PTY fails fast instead of waiting on /dev/tty
            pid, master = pty.fork()
            if pid == 0:
                env = headless_transfer_env({k: v for k, v in os.environ.items() if not k.endswith("_ASKPASS")})
                res = subprocess.run(
                    ["ssh-keygen", "-y", "-f", str(key)],
                    capture_output=True,
                    text=True,
                    env=env,
                    timeout=3,
                )
                print(json.dumps({"rc": res.returncode, "stderr": res.stderr}), flush=True)
                os._exit(0)
            raw = bytearray()
            try:
                while True:
                    try:
                        chunk = os.read(master, 4096)
                        if not chunk:
                            break
                        raw.extend(chunk)
                    except OSError as exc:
                        if exc.errno == errno.EIO:
                            break
                        raise
            finally:
                os.close(master)
                _, st = os.waitpid(pid, 0)
            self.assertEqual(os.waitstatus_to_exitcode(st), 0, raw)
            unassisted = json.loads(raw.decode("utf-8", "replace").strip())
            self.assertNotEqual(unassisted["rc"], 0, unassisted)
            self.assertIsNotNone(
                _headless_prompt_error(["git", "clone", "ssh://user:tok@example.invalid/r"], unassisted["stderr"]),
                unassisted,
            )

            # 2. With GIT_ASKPASS configured, headless_transfer_env bridges to SSH_ASKPASS + SSH_ASKPASS_REQUIRE=force
            askpass = base / "askpass.sh"
            askpass.write_text("#!/bin/sh\nprintf 'secretpass\\n'\n", encoding="utf-8")
            askpass.chmod(0o755)
            assisted_env = headless_transfer_env({"PATH": os.environ.get("PATH", ""), "GIT_ASKPASS": str(askpass)})
            self.assertEqual(assisted_env["GIT_TERMINAL_PROMPT"], "0")
            self.assertEqual(assisted_env["SSH_ASKPASS"], str(askpass))
            self.assertEqual(assisted_env["SSH_ASKPASS_REQUIRE"], "force")
            ok_res = subprocess.run(
                ["ssh-keygen", "-y", "-f", str(key)],
                capture_output=True,
                text=True,
                env=assisted_env,
                timeout=3,
                check=True,
            )
            self.assertTrue(ok_res.stdout.startswith("ssh-ed25519 "), ok_res.stdout)


@unittest.skipUnless(os.name == "nt", "Windows transfer console")
class WindowsTransferConsoleTests(unittest.TestCase):
    def test_interactive_caller_runs_transfer_in_isolated_windowless_console(self):
        with tempfile.TemporaryDirectory() as tmp:
            base = Path(tmp)
            probe = base / "probe.py"
            caller = base / "caller.py"
            probe.write_text(
                "import ctypes, json, os\n"
                "from ctypes import wintypes\n"
                "kernel32 = ctypes.WinDLL('kernel32', use_last_error=True)\n"
                "user32 = ctypes.WinDLL('user32', use_last_error=True)\n"
                "kernel32.GetConsoleWindow.restype = wintypes.HWND\n"
                "hwnd = kernel32.GetConsoleWindow()\n"
                "pids = (wintypes.DWORD * 32)()\n"
                "count = kernel32.GetConsoleProcessList(pids, 32)\n"
                "print(json.dumps({\n"
                "    'hwnd': int(hwnd or 0),\n"
                "    'visible': bool(user32.IsWindowVisible(hwnd)) if hwnd else False,\n"
                "    'console_pids': [int(pids[i]) for i in range(min(count, 32))],\n"
                "}))\n",
                encoding="utf-8",
            )
            caller.write_text(
                "import json, os, sys\n"
                "from hagency_cli.workspace.git_transfer import run_transfer\n"
                "with open('CONIN$', 'r', encoding='utf-8') as tty_in:\n"
                "    os.dup2(tty_in.fileno(), 0)\n"
                "    sys.stdin = tty_in\n"
                "    assert sys.stdin.isatty(), 'expected interactive console stdin'\n"
                f"    result = run_transfer([sys.executable, {str(probe)!r}], cwd=None, timeout=10)\n"
                "data = json.loads(result.stdout)\n"
                "data['caller_pid'] = os.getpid()\n"
                "print(json.dumps(data))\n",
                encoding="utf-8",
            )
            startup = subprocess.STARTUPINFO()
            startup.dwFlags |= subprocess.STARTF_USESHOWWINDOW
            startup.wShowWindow = subprocess.SW_HIDE
            completed = subprocess.run(
                [sys.executable, str(caller)],
                creationflags=subprocess.CREATE_NEW_CONSOLE,
                startupinfo=startup,
                capture_output=True,
                text=True,
                timeout=15,
                env={
                    **os.environ,
                    "PYTHONPATH": str(Path(__file__).resolve().parents[1] / "src"),
                },
                check=True,
            )

        report = json.loads(completed.stdout)
        self.assertEqual(report["hwnd"], 0, report)
        self.assertFalse(report["visible"], report)
        self.assertGreaterEqual(len(report["console_pids"]), 1, report)
        self.assertNotIn(report["caller_pid"], report["console_pids"], report)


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

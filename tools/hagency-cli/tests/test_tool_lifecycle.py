import contextlib
import hashlib
import io
import os
import shutil
import sqlite3
import subprocess
import sys
import tempfile
import threading
import time
import unittest
from tests.support import IsolatedConfig
import zipfile
from pathlib import Path
from unittest.mock import patch

from hagency_cli.cli import main
from hagency_cli.workspace import (
    ffmpeg_portable,
    tool_native,
    tool_packages,
    tool_state,
)
from hagency_cli.workspace.config import write_toml
from hagency_cli.workspace.errors import WorkspaceError
from hagency_cli.workspace.operations import tools
from hagency_cli.workspace.tool_catalog import Status, effective_tools
from hagency_cli.workspace.tool_process import process


class ToolLifecycleTests(IsolatedConfig, unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name).resolve()
        self.public = self.root / "installed"
        self.enterContext(
            patch.dict(os.environ, {"XDG_STATE_HOME": str(self.root / "state")})
        )
        self.registry = self.root / ".agents/config/hagency/config.toml"
        self.declare({"demo": {"install": "uv"}})

    def declare(self, entries):
        registry = {"tool": entries}
        write_toml(self.registry, registry)
        return effective_tools(registry, {})

    def cli(self, *args, code=0):
        output = io.StringIO()
        with contextlib.redirect_stdout(output), contextlib.redirect_stderr(output):
            try:
                main([*args, "--root", str(self.root)])
                actual = 0
            except SystemExit as exc:
                actual = exc.code
        self.assertEqual(actual, code, output.getvalue())
        return output.getvalue()

    def records(self, name):
        with tool_state.receipts(False) as db:
            return tool_state.list_receipts(db, name)

    def wheel(self, version):
        name = "hgc_review_fixture"
        file = self.root / f"{name}-{version}-py3-none-any.whl"
        prefix = f"{name}-{version}.dist-info/"
        with zipfile.ZipFile(file, "w") as wheel:
            wheel.writestr(name + ".py", f"def main():\n    print({version!r})\n")
            wheel.writestr(
                prefix + "METADATA",
                f"Metadata-Version: 2.1\nName: hgc-review-fixture\nVersion: {version}\n",
            )
            wheel.writestr(
                prefix + "WHEEL",
                "Wheel-Version: 1.0\nGenerator: hgc-test\nRoot-Is-Purelib: true\nTag: py3-none-any\n",
            )
            wheel.writestr(
                prefix + "entry_points.txt",
                f"[console_scripts]\nhgc-review-fixture = {name}:main\n",
            )
            files = [*wheel.namelist(), prefix + "RECORD"]
            wheel.writestr(files[-1], "".join(f"{item},,\n" for item in files))

    @unittest.skipUnless(shutil.which("uv"), "real uv tool installation")
    def test_upstream_uv_uses_configured_package_sources_without_installing(self):
        tool = self.declare(
            {
                "demo": {
                    "install": "uv",
                    "package": "hgc-review-fixture[x]",
                    "version": "<3",
                }
            }
        )["demo"]
        for version in ("1.0", "2.0", "2.9rc1", "3.0"):
            self.wheel(version)
        with patch.dict(
            os.environ,
            {
                "UV_NO_INDEX": "1",
                "UV_OFFLINE": "1",
                "UV_FIND_LINKS": str(self.root),
                "UV_TOOL_DIR": str(self.public),
            },
        ):
            self.assertEqual(tool_packages.compatible_version(tool, "uv"), "2.0")
        self.assertFalse(self.public.exists())

    @unittest.skipUnless(shutil.which("uv"), "real uv tool installation")
    def test_offline_uv_cli_install_upgrade_and_uninstall(self):
        name = "hgc-review-fixture"
        self.declare({name: {"install": "uv"}})
        self.enterContext(
            patch.dict(
                os.environ,
                {
                    "UV_NO_CONFIG": "1",
                    "UV_OFFLINE": "1",
                    "UV_NO_INDEX": "1",
                    "UV_FIND_LINKS": str(self.root),
                    "UV_CACHE_DIR": str(self.root / "cache"),
                    "UV_PYTHON": sys.executable,
                    "UV_PYTHON_DOWNLOADS": "never",
                },
            )
        )
        expose = self.enterContext(
            patch.object(tool_state, "expose_windows", return_value=True)
        )
        self.wheel("1.0")
        if os.name == "nt":
            expose.side_effect = [OSError("registry unavailable"), True, False, True]
            self.assertIn(
                "registry unavailable",
                self.cli("tool", "i", name, "--install-dir", str(self.public), code=1),
            )
            self.assertEqual(len(self.records(name)), 1)
        self.cli("tool", "i", name, "--install-dir", str(self.public))
        (record,) = self.records(name)
        self.assertTrue(Path(record.path).is_file())
        self.assertIn(
            "not-on-path", self.cli("tool", "check", name, "--strict", code=1)
        )
        reused = self.cli("tool", "i", name, "--dry-run")
        self.assertIn(f"Installed: {name}\tavailable\t1.0\t{record.path}", reused)
        self.assertIn(f"PATH: {name}\tmissing\t-\t-", reused)

        shadow = self.root / "other-bin"
        shadow.mkdir()
        other = shadow / (name + ".cmd" if os.name == "nt" else name)
        other.write_text("@echo 0.9\n" if os.name == "nt" else "#!/bin/sh\necho 0.9\n")
        other.chmod(0o755)
        with patch.dict(
            os.environ, {"PATH": str(shadow) + os.pathsep + os.environ["PATH"]}
        ):
            reused = self.cli("tool", "i", name, "--dry-run")
            self.assertIn(f"Installed: {name}\tavailable\t1.0", reused)
            self.assertIn(f"PATH: {name}\tavailable\t0.9\t", reused)

        self.enterContext(
            patch.dict(
                os.environ,
                {"PATH": str(self.public / "bin") + os.pathsep + os.environ["PATH"]},
            )
        )
        self.assertEqual(
            self.cli("tool", "check", name, "--strict").splitlines()[1].split()[:3],
            [name, "ok", "1.0"],
        )
        if os.name == "nt":
            with tool_state.receipts(False) as db:
                self.assertEqual(
                    db.execute("SELECT path FROM published_dirs").fetchall(),
                    [(str(Path(record.path).parent),)],
                )
        self.wheel("2.0")
        self.cli("tool", "u", name)
        self.assertEqual(
            self.cli("tool", "check", name, "--strict").splitlines()[1].split()[:3],
            [name, "ok", "2.0"],
        )
        self.cli("tool", "uninstall", name)
        self.assertFalse(Path(record.path).exists())
        self.assertEqual(self.records(name), [])
        self.assertIn("missing", self.cli("tool", "check", name, "--strict", code=1))
        if os.name == "nt":
            expose.assert_called_with(Path(record.path).parent, remove=True)
            with tool_state.receipts(False) as db:
                self.assertEqual(
                    db.execute("SELECT path FROM published_dirs").fetchall(), []
                )

    def test_forget_after_catalog_removal_selects_one_receipt_and_leaves_files(self):
        dirs = [self.public, self.root / "second"]
        with tool_state.receipts(True) as db:
            for root in dirs:
                root.mkdir()
                binary = root / "demo.exe"
                binary.write_bytes(b"manually replaced")
                tool_state.remember(
                    db,
                    tool_state.Receipt(
                        "demo", str(root), "uv", "demo", str(binary), None
                    ),
                )
                db.execute("INSERT INTO published_dirs (path) VALUES (?)", (str(root),))
        self.cli("tool", "rm", "demo")
        probe = self.enterContext(patch.object(tools, "probe"))
        expose = self.enterContext(patch.object(tool_state, "expose_windows"))
        self.assertIn(
            "multiple recorded",
            self.cli("tool", "uninstall", "demo", "--forget", code=1),
        )
        command = [
            "tool",
            "uninstall",
            "demo",
            "--forget",
            "--install-dir",
            str(dirs[0]),
        ]
        self.assertIn("Would forget", self.cli(*command, "--dry-run"))
        self.assertEqual(len(self.records("demo")), 2)
        self.assertIn("Forgot", self.cli(*command))
        self.assertEqual([r.root for r in self.records("demo")], [str(dirs[1])])
        self.assertEqual((dirs[0] / "demo.exe").read_bytes(), b"manually replaced")
        probe.assert_not_called()
        expose.assert_not_called()

    def test_installer_leaves_database_writable_and_excludes_competing_package(self):
        tool = self.declare({"demo": {"install": "uv"}})["demo"]
        with tool_state.receipts(True) as db:
            file = db.execute("PRAGMA database_list").fetchone()[2]

        def installer(*args, **kwargs):
            with contextlib.closing(sqlite3.connect(file, timeout=0)) as other:
                other.execute("BEGIN IMMEDIATE")
            child = subprocess.run(
                [
                    sys.executable,
                    "-c",
                    (
                        "from hagency_cli.workspace.tool_state import tool_lock\n"
                        "from hagency_cli.workspace.errors import WorkspaceError\n"
                        "with tool_lock('independent-tool'): pass\n"
                        "try:\n with tool_lock('demo'): pass\n"
                        "except WorkspaceError as e:\n print(e)\n"
                        "else:\n raise AssertionError('overlapping install allowed')"
                    ),
                ],
                check=False,
                capture_output=True,
                text=True,
                timeout=15,
            )
            self.assertEqual(child.returncode, 0, child.stderr)
            self.assertIn("another tool operation", child.stdout)
            raise WorkspaceError("simulated installer failure")

        with (
            patch.object(tool_packages, "change_package", side_effect=installer),
            patch.object(tools.shutil, "which", return_value="uv"),
            self.assertRaisesRegex(WorkspaceError, "simulated installer failure"),
        ):
            tools.manage_tool(tool, "install", install_dir=str(self.public))
        self.assertEqual(self.records("demo"), [])
        with tool_state.tool_lock("demo"):
            pass

    def test_invalid_metadata_has_source_and_empty_results_are_valid(self):
        tool = self.declare({"demo": {"install": "uv"}})["demo"]
        receipt = self.public / "uv/demo/uv-receipt.toml"
        receipt.parent.mkdir(parents=True)
        for content in ("[other]\n", '[tool]\nentrypoints = [{name = "demo"}]'):
            receipt.write_text(content)
            with self.assertRaisesRegex(WorkspaceError, "invalid metadata from"):
                tool_packages.owned_entry(tool, "uv", self.public)
        with patch.object(tool_native, "query_json", return_value={"casks": []}):
            self.assertEqual(tool_native.candidates("brew", "demo"), [])
        with (
            patch.object(
                tool_native, "query_json", return_value={"formulae": [{"name": "demo"}]}
            ),
            self.assertRaisesRegex(WorkspaceError, "brew info for demo"),
        ):
            tool_native.candidates("brew", "demo")
        with patch.object(tool_packages, "query_json", return_value=[]):
            self.assertIsNone(tool_packages.owned_entry(tool, "pnpm", None))

    def test_pnpm_fallback_uses_the_row_that_owns_the_package(self):
        tool = self.declare({"demo": {"install": "pnpm"}})["demo"]
        directory = self.public / "node_modules/demo"
        directory.mkdir(parents=True)
        (directory / "package.json").write_text('{"name":"demo","bin":"run.js"}')
        target = directory / "run.js"
        target.touch()
        shim = self.root / ("demo.cmd" if os.name == "nt" else "demo")
        os.link(target, shim)
        rows = [
            {"path": str(self.root / "wrong")},
            {"path": str(self.public), "dependencies": {"demo": {}}},
        ]
        with (
            patch.object(tool_packages, "query_json", return_value=rows),
            patch.object(tool_packages, "process") as run,
        ):
            run.return_value.stdout = str(self.root)
            self.assertEqual(tool_packages.owned_entry(tool, "pnpm", None), shim)

    def test_ambiguous_winget_registration_preserves_external_installation(self):
        tool = self.declare({"demo": {"install": "winget"}})["demo"]
        for child in ("old", "new"):
            directory = self.public / child
            directory.mkdir(parents=True)
            (directory / "demo.exe").touch()
        with (
            patch.object(tool_native, "winget_location", return_value=self.public),
            patch.object(tools.shutil, "which", return_value="winget"),
            patch.object(tool_native, "change_native") as change,
        ):
            with self.assertRaisesRegex(WorkspaceError, "unique demo.exe"):
                tools.manage_tool(
                    tool, "install", install_dir=str(self.root / "separate")
                )
            change.assert_not_called()

    @unittest.skipUnless(os.name == "nt", "Windows PATH ownership")
    def test_unpublish_only_after_last_record_and_command_are_gone(self):
        self.public.mkdir()
        directory = str(self.public)
        expose = self.enterContext(
            patch.object(tool_state, "expose_windows", return_value=True)
        )
        records = [
            tool_state.Receipt(
                name, directory, "uv", name, str(self.public / (name + ".exe")), None
            )
            for name in ("first", "last")
        ]
        with tool_state.receipts(True) as db:
            for record in records:
                tool_state.remember(db, record)
            db.execute("INSERT INTO published_dirs (path) VALUES (?)", (directory,))
            tool_state.release_receipt(db, records[0])
            expose.assert_not_called()
            unrelated = self.public / "unrelated.cmd"
            unrelated.touch()
            tool_state.release_receipt(db, records[1])
            expose.assert_not_called()
            unrelated.unlink()
            tool_state.remember(db, records[1])
            tool_state.release_receipt(db, records[1])
            expose.assert_called_once_with(self.public, remove=True)

    def test_native_noop_uses_one_discovery_and_probe(self):
        tool = self.declare(
            {"demo": {"install": "brew", "post_install_args": ["setup"]}}
        )["demo"]
        path = Path(sys.executable)
        with (
            patch.object(tools, "active_path", return_value=path),
            patch.object(tools.shutil, "which", return_value="brew"),
            patch.object(tool_native, "owned_entry", return_value=path) as owner,
            patch.object(tool_native, "compatible", return_value="1.2"),
            patch.object(
                tools,
                "probe",
                return_value=Status(path, tools.upstream_version("1.2"), "available"),
            ) as probe,
            patch.object(tool_native, "change_native") as change,
            patch.object(tools, "_spawn_post_install") as post_run,
        ):
            events = []
            tools.manage_tool(tool, "upgrade", progress=events.append)
            self.assertEqual(len(events), 1)
            owner.assert_called_once()
            probe.assert_called_once()
            change.assert_not_called()
            post_run.assert_not_called()

    @unittest.skipUnless(os.name == "nt", "native Windows lacks POSIX UID")
    def test_msys_pacman_has_no_posix_privilege_check(self):
        tool = self.declare({"demo": {"install": "pacman"}})["demo"]
        with patch.object(tool_native, "process") as run:
            tool_native.change_native(tool, "pacman", None, "install", "1.0", ())
            self.assertEqual(
                run.call_args.args[0], ["pacman", "-S", "--noconfirm", "demo"]
            )

    def test_portable_rejects_corrupt_download_and_changed_destination(self):
        tool = self.declare({"ffmpeg": {}})["ffmpeg"]
        path = ffmpeg_portable.destination(self.public)
        data = io.BytesIO()
        with zipfile.ZipFile(data, "w") as bundle:
            bundle.writestr("bin/" + path.name, b"verified binary")
        content = data.getvalue()
        with (
            patch.object(ffmpeg_portable, "release") as release,
            patch.object(
                ffmpeg_portable, "fetch", side_effect=lambda _: io.BytesIO(content)
            ),
            patch.object(
                ffmpeg_portable, "probe", return_value=Status(path, None, "available")
            ),
        ):
            release.return_value = ("test-url", "0" * 64)
            with self.assertRaisesRegex(WorkspaceError, "checksum mismatch"):
                ffmpeg_portable.change_portable(tool, path, None, False)
            self.assertFalse(path.exists())
            release.return_value = ("test-url", hashlib.sha256(content).hexdigest())
            checksum = ffmpeg_portable.change_portable(tool, path, None, False)
            self.assertEqual(path.read_bytes(), b"verified binary")
            with tool_state.receipts(True) as db:
                tool_state.remember(
                    db,
                    tool_state.Receipt(
                        "ffmpeg",
                        str(self.public),
                        "portable",
                        "ffmpeg",
                        str(path),
                        checksum,
                    ),
                )
            path.write_bytes(b"replaced")
            with self.assertRaisesRegex(WorkspaceError, "unrecognized file"):
                tools.manage_tool(tool, "uninstall", install_dir=str(self.public))
            self.assertEqual(path.read_bytes(), b"replaced")
            self.assertEqual(len(self.records("ffmpeg")), 1)

    def test_installer_progress_is_visible_before_exit_and_retains_errors(self):
        signal = self.root / "continue"
        code = (
            "import pathlib, sys, time\np=pathlib.Path(sys.argv[1])\n"
            "print('waiting', flush=True)\nwhile not p.exists(): time.sleep(0.01)\n"
            "print('diagnostic', file=sys.stderr)\nsys.exit(3)"
        )

        def receive(event):
            if event.message == "waiting":
                signal.touch()

        with self.assertRaisesRegex(WorkspaceError, r"(?s)exited 3:.*diagnostic"):
            process(
                [sys.executable, "-c", code, str(signal)], progress=receive, timeout=10
            )
        with self.assertRaisesRegex(WorkspaceError, "timed out"):
            process(
                [sys.executable, "-c", "import time; time.sleep(10)"],
                progress=receive,
                timeout=0.2,
            )

    @unittest.skipUnless(os.name == "posix", "requires a pseudo-terminal")
    def test_interactive_hook_can_prompt_but_noninteractive_hook_has_no_stdin(self):
        import pty

        command = (
            "import sys; from hagency_cli.workspace.tool_process import process; "
            "process([sys.executable, '-c', 'import sys; print(sys.stdin.isatty(), input())'], "
            "interactive=True, timeout=5)"
        )
        with contextlib.ExitStack() as stack:
            master, slave = pty.openpty()
            stack.callback(os.close, master)
            stack.callback(os.close, slave)
            os.write(master, b"yes\n")
            result = subprocess.run(
                [sys.executable, "-c", command], stdin=slave, capture_output=True,
                check=True, text=True, timeout=10,
            )
        self.assertIn("True yes", result.stdout)
        with patch.object(sys.stdin, "isatty", return_value=False):
            result = process(
                [sys.executable, "-c", "import sys; print(sys.stdin.read() == '')"],
                interactive=True,
            )
        self.assertEqual(result.stdout.strip(), "True")

    def test_profile_continues_after_one_tool_fails(self):
        self.declare({name: {"install": "uv"} for name in ("first", "second", "last")})
        profile = self.root / ".agents/config/hagency/profiles/dev/config.toml"
        profile.parent.mkdir(parents=True)
        write_toml(profile, {"name": "dev"})
        with patch.object(
            tools,
            "manage_tool",
            side_effect=[WorkspaceError("denied"), None, WorkspaceError("offline")],
        ) as manage:
            out = self.cli(
                "c", "i", "-P", "dev", "-T", "--dry-run", "--dir", str(self.root), code=1
            )
        self.assertEqual(
            [call.args[0].name for call in manage.call_args_list],
            ["first", "second", "last"],
        )
        self.assertIn("first: denied", out)
        self.assertIn("last: offline", out)

    def _post_install_fixture(self):
        tool = self.declare(
            {
                "playwright": {
                    "install": "pnpm",
                    "post_install_args": ["install-deps", "chromium"],
                }
            }
        )["playwright"]
        entry = self.public / "pnpm/playwright"
        post_calls = []

        def fake_change(_tool, _method, _root, action, _args, _current, progress=None):
            if action == "uninstall":
                entry.unlink(missing_ok=True)
            else:
                entry.parent.mkdir(parents=True, exist_ok=True)
                entry.write_text("#!/bin/sh\n")

        def fake_owned(_tool, _method, _root):
            return entry if entry.is_file() else None

        def assert_locked():
            with self.assertRaisesRegex(WorkspaceError, "another tool operation"):
                with tools.tool_lock(
                    tool.name, tool.command, tools.canonicalize_name(tool.package)
                ):
                    pass

        def assert_unlocked():
            with tools.tool_lock(
                tool.name, tool.command, tools.canonicalize_name(tool.package)
            ):
                pass

        class FakeChild:
            def __init__(self, *, interactive_tty, progress, code=0, line="deps installed"):
                self.returncode = code
                self.stdout = (
                    io.StringIO(line + "\n")
                    if (not interactive_tty and progress is not None)
                    else None
                )
                self.stderr = None

            def poll(self):
                return self.returncode

            def kill(self):
                pass

            def wait(self, timeout=None):
                assert_unlocked()
                return self.returncode

            def communicate(self, timeout=None):
                assert_unlocked()
                return ("", "")

        def fake_spawn_post(command, *, env=None, interactive_tty=False, progress=None):
            # Child creation MUST happen while tool_lock is still held.
            assert_locked()
            post_calls.append((command, env.get("PATH", "") if env else ""))
            return FakeChild(interactive_tty=interactive_tty, progress=progress)

        return tool, entry, post_calls, fake_change, fake_owned, fake_spawn_post

    def test_post_install_is_opt_in_on_install_upgrade_and_uninstall(self):
        tool, entry, post_calls, fake_change, fake_owned, fake_post = (
            self._post_install_fixture()
        )
        with (
            patch.object(tools.shutil, "which", return_value="pnpm"),
            patch.object(tool_packages, "change_package", side_effect=fake_change),
            patch.object(tool_packages, "owned_entry", side_effect=fake_owned),
            patch.object(
                tools,
                "probe",
                side_effect=lambda _t, p: Status(
                    p, tools.upstream_version("1.55.0"), "available"
                ),
            ),
            patch.object(tools, "_spawn_post_install", side_effect=fake_post),
            patch.object(tool_state, "expose_windows", return_value=True),
        ):
            preview = []
            tools.manage_tool(
                tool,
                "install",
                install_dir=str(self.public),
                dry_run=True,
                progress=preview.append,
            )
            self.assertFalse(any("post-install" in e.message for e in preview))

            # Unscoped service calls (retry_options=None) show direct executable only.
            unscoped_events = []
            tools.manage_tool(
                tool,
                "install",
                install_dir=str(self.public),
                progress=unscoped_events.append,
            )
            self.assertEqual(post_calls, [])
            self.assertTrue(
                any(
                    "Note: post-install step not run by default" in e.message
                    and str(entry) in e.message
                    and "hgc tool install" not in e.message
                    for e in unscoped_events
                )
            )

            # Scoped CLI calls include the reconstructed `hgc tool install ... --post-install` hint.
            scoped_events = []
            tools.manage_tool(
                tool,
                "upgrade",
                install_dir=str(self.public),
                retry_options=("--profile", "dev"),
                progress=scoped_events.append,
            )
            self.assertEqual(post_calls, [])
            expected_hint = tools._retry_post_install_command(
                tool, ("--profile", "dev", "--install-dir", str(self.public))
            )
            self.assertTrue(
                any(
                    expected_hint in e.message and str(entry) in e.message
                    for e in scoped_events
                )
            )

            uninstall_preview = []
            tools.manage_tool(
                tool,
                "uninstall",
                install_dir=str(self.public),
                dry_run=True,
                progress=uninstall_preview.append,
            )
            self.assertFalse(
                any("post-install" in e.message for e in uninstall_preview)
            )
            tools.manage_tool(tool, "uninstall", install_dir=str(self.public))
            self.assertEqual(post_calls, [])

    def test_post_install_runs_when_explicitly_requested_across_install_upgrade_and_reuse(
        self,
    ):
        tool, entry, post_calls, fake_change, fake_owned, fake_post = (
            self._post_install_fixture()
        )
        with (
            patch.object(tools.shutil, "which", return_value="pnpm"),
            patch.object(tool_packages, "change_package", side_effect=fake_change),
            patch.object(tool_packages, "owned_entry", side_effect=fake_owned),
            patch.object(
                tools,
                "probe",
                side_effect=lambda _t, p: Status(
                    p, tools.upstream_version("1.55.0"), "available"
                ),
            ),
            patch.object(tools, "_spawn_post_install", side_effect=fake_post),
            patch.object(tool_state, "expose_windows", return_value=True),
            patch.object(sys.stdin, "isatty", return_value=False),
        ):
            preview = []
            tools.manage_tool(
                tool,
                "install",
                install_dir=str(self.public),
                dry_run=True,
                post_install=True,
                progress=preview.append,
            )
            self.assertTrue(
                any(
                    "Would run post-install: playwright install-deps chromium"
                    in e.message
                    for e in preview
                )
            )
            self.assertEqual(post_calls, [])

            install_events = []
            tools.manage_tool(
                tool,
                "install",
                install_dir=str(self.public),
                post_install=True,
                progress=install_events.append,
            )
            self.assertEqual(len(post_calls), 1)
            self.assertEqual(
                post_calls[0][0], [str(entry), "install-deps", "chromium"]
            )
            self.assertEqual(
                post_calls[0][1].split(os.pathsep)[0], str(entry.parent)
            )
            self.assertTrue(
                any("Running post-install:" in e.message for e in install_events)
            )
            self.assertTrue(any(e.message == "deps installed" for e in install_events))

            # Recorded reuse with post_install=True previews & runs without reinstalling.
            expected_rerun = "Would run post-install: " + tools.shlex.join(
                (str(entry), "install-deps", "chromium")
            )
            rerun_preview = []
            tools.manage_tool(
                tool,
                "install",
                install_dir=str(self.public),
                dry_run=True,
                post_install=True,
                progress=rerun_preview.append,
            )
            self.assertTrue(any(expected_rerun in e.message for e in rerun_preview))
            with patch.object(
                tool_packages,
                "change_package",
                side_effect=AssertionError("should reuse without reinstalling"),
            ):
                tools.manage_tool(
                    tool,
                    "install",
                    install_dir=str(self.public),
                    post_install=True,
                )
            self.assertEqual(len(post_calls), 2)

            # Active PATH reuse without receipt runs when post_install=True.
            with (
                patch.object(tools, "active_path", return_value=entry),
                patch.object(tools, "choose_receipt", return_value=None),
                patch.object(
                    tool_packages,
                    "change_package",
                    side_effect=AssertionError("should reuse active executable"),
                ),
            ):
                tools.manage_tool(tool, "install", post_install=True)
            self.assertEqual(len(post_calls), 3)

            # Upgrade with post_install=True runs post_install_args.
            tools.manage_tool(
                tool, "upgrade", install_dir=str(self.public), post_install=True
            )
            self.assertEqual(len(post_calls), 4)

    def test_post_install_runs_on_native_matching_version_reuse(self):
        tool = self.declare(
            {"demo": {"install": "brew", "post_install_args": ["setup"]}}
        )["demo"]
        path = Path(sys.executable)

        class OkChild:
            returncode = 0
            stdout = None
            stderr = None

            def poll(self):
                return 0

            def wait(self, timeout=None):
                return 0

            def communicate(self, timeout=None):
                return ("", "")

        with (
            patch.object(tools, "active_path", return_value=path),
            patch.object(tools.shutil, "which", return_value="brew"),
            patch.object(tool_native, "owned_entry", return_value=path),
            patch.object(tool_native, "compatible", return_value="1.2"),
            patch.object(
                tools,
                "probe",
                return_value=Status(path, tools.upstream_version("1.2"), "available"),
            ),
            patch.object(
                tool_native,
                "change_native",
                side_effect=AssertionError("should reuse matching native version"),
            ),
            patch.object(tools, "_spawn_post_install", return_value=OkChild()) as post_run,
        ):
            tools.manage_tool(tool, "upgrade", post_install=True, retry_options=())
            post_run.assert_called_once()
            self.assertEqual(post_run.call_args.args[0], [str(path), "setup"])
            post_run.side_effect = WorkspaceError("setup failed")
            with self.assertRaisesRegex(
                WorkspaceError,
                r"reused.*setup failed.*hgc tool install demo --post-install",
            ):
                tools.manage_tool(tool, "upgrade", post_install=True, retry_options=())

    def test_post_install_skipped_on_probe_failure_and_reports_install_with_retry_on_error(
        self,
    ):
        tool = self.declare(
            {
                "playwright": {
                    "install": "pnpm",
                    "post_install_args": ["install-deps", "chromium"],
                }
            }
        )["playwright"]
        entry = self.public / "pnpm/playwright"

        def fake_change(*_args, **_kwargs):
            entry.parent.mkdir(parents=True, exist_ok=True)
            entry.write_text("#!/bin/sh\n")

        def fake_owned(*_args, **_kwargs):
            return entry if entry.is_file() else None

        with (
            patch.object(tools.shutil, "which", return_value="pnpm"),
            patch.object(tool_packages, "change_package", side_effect=fake_change),
            patch.object(tool_packages, "owned_entry", side_effect=fake_owned),
            patch.object(
                tools, "probe", return_value=Status(entry, None, "unavailable")
            ),
            patch.object(tools, "_spawn_post_install") as post_run,
        ):
            with self.assertRaisesRegex(WorkspaceError, "failed verification"):
                tools.manage_tool(
                    tool, "install", install_dir=str(self.public), post_install=True
                )
            post_run.assert_not_called()
            self.assertEqual(self.records("playwright"), [])

        entry.unlink()
        events = []
        with (
            patch.object(tools.shutil, "which", return_value="pnpm"),
            patch.object(tool_packages, "change_package", side_effect=fake_change),
            patch.object(tool_packages, "owned_entry", side_effect=fake_owned),
            patch.object(
                tools,
                "probe",
                return_value=Status(entry, tools.upstream_version("1.55.0"), "available"),
            ),
            patch.object(
                tools, "_spawn_post_install", side_effect=WorkspaceError("sudo failed")
            ) as post_run,
            patch.object(tool_state, "expose_windows", return_value=True),
        ):
            with self.assertRaisesRegex(
                WorkspaceError,
                r"installed and recorded.*sudo failed.*hgc tool install playwright --install-dir .+ --post-install",
            ):
                tools.manage_tool(
                    tool,
                    "install",
                    install_dir=str(self.public),
                    post_install=True,
                    retry_options=(),
                    progress=events.append,
                )
            post_run.assert_called_once()
            self.assertEqual(len(self.records("playwright")), 1)
            self.assertTrue(any("playwright" in e.message for e in events))

    def test_post_install_retry_with_install_args_reuses_package_and_preserves_catalog_scope(
        self,
    ):
        # Ambient workspace catalog defines a different hook from the `ci` profile.
        self.declare(
            {
                "playwright": {
                    "install": "pnpm",
                    "post_install_args": ["install-deps", "chromium"],
                }
            }
        )
        ci_profile = self.root / ".agents/config/hagency/profiles/ci/config.toml"
        ci_profile.parent.mkdir(parents=True)
        write_toml(
            ci_profile,
            {
                "name": "ci",
                "tool": {
                    "playwright": {
                        "install": "pnpm",
                        "install_args": ["--prefer-offline", "--frozen-lockfile"],
                        "post_install_args": ["install", "firefox"],
                    }
                },
            },
        )
        entry = self.public / "pnpm/playwright"
        backend_calls = []
        hook_calls = []
        fail_next_hook = False

        def fake_change(_tool, _method, _root, action, args, _current, progress=None):
            backend_calls.append((action, args))
            entry.parent.mkdir(parents=True, exist_ok=True)
            entry.write_text("#!/bin/sh\n")

        def fake_owned(_tool, _method, _root):
            return entry if entry.is_file() else None

        class HookChild:
            def __init__(self, code, err=""):
                self.returncode = code
                self.stdout = io.StringIO(err) if err else io.StringIO("")
                self.stderr = None

            def poll(self):
                return self.returncode

            def kill(self):
                pass

            def wait(self, timeout=None):
                return self.returncode

            def communicate(self, timeout=None):
                return ("", "")

        def fake_spawn(command, **_kwargs):
            hook_calls.append(command)
            if fail_next_hook:
                return HookChild(1, "network timeout\n")
            return HookChild(0)

        target_dir = self.root / "project"
        target_dir.mkdir()
        with (
            patch.object(tools.shutil, "which", return_value="pnpm"),
            patch.object(tool_packages, "change_package", side_effect=fake_change),
            patch.object(tool_packages, "owned_entry", side_effect=fake_owned),
            patch.object(
                tools,
                "probe",
                side_effect=lambda _t, p: Status(
                    p, tools.upstream_version("1.55.0"), "available"
                ),
            ),
            patch.object(tools, "_spawn_post_install", side_effect=fake_spawn),
            patch.object(tool_state, "expose_windows", return_value=True),
        ):
            # 1) `config apply --with-tools` stays opt-in, passes saved `install_args` on first
            #    install, and omits any misleading ambient `hgc tool install` suggestion.
            apply_out = self.cli(
                "config",
                "apply",
                "-P",
                "ci",
                "--with-tools",
                "--dir",
                str(target_dir),
                "--install-dir",
                str(self.public),
            )
            self.assertEqual(
                backend_calls,
                [("install", ("--prefer-offline", "--frozen-lockfile"))],
            )
            self.assertEqual(hook_calls, [])
            self.assertNotIn("hgc tool install", apply_out)
            self.assertIn("install firefox", apply_out)

            # Re-running `config apply --with-tools` reuses the installation despite `install_args`.
            self.cli(
                "config",
                "apply",
                "-P",
                "ci",
                "--with-tools",
                "--dir",
                str(target_dir),
                "--install-dir",
                str(self.public),
            )
            self.assertEqual(len(backend_calls), 1)

            # 2) Failing hook after `upgrade --post-install` preserves originating selectors.
            fail_next_hook = True
            err_out = self.cli(
                "tool",
                "upgrade",
                "playwright",
                "--profile",
                "ci",
                "--install-dir",
                str(self.public),
                "--post-install",
                code=1,
            )
            self.assertEqual(len(backend_calls), 2)
            self.assertEqual(hook_calls, [[str(entry), "install", "firefox"]])
            self.assertIn("--profile ci", err_out)
            self.assertIn(f"--root {tools.shlex.quote(str(self.root))}", err_out)
            self.assertIn(
                f"--install-dir {tools.shlex.quote(str(self.public))}", err_out
            )
            self.assertIn("--post-install", err_out)

            # 3) Retrying `tool install ... --post-install` with the preserved scope reuses
            #    the verified binary WITHOUT invoking the package backend again.
            fail_next_hook = False
            self.cli(
                "tool",
                "install",
                "playwright",
                "--profile",
                "ci",
                "--install-dir",
                str(self.public),
                "--post-install",
            )
            self.assertEqual(len(backend_calls), 2)
            self.assertEqual(
                hook_calls,
                [
                    [str(entry), "install", "firefox"],
                    [str(entry), "install", "firefox"],
                ],
            )

            # 4) Explicit passthrough installer arguments after `--` still force the manager.
            out = io.StringIO()
            with contextlib.redirect_stdout(out), contextlib.redirect_stderr(out):
                try:
                    main(
                        [
                            "tool",
                            "install",
                            "playwright",
                            "--profile",
                            "ci",
                            "--root",
                            str(self.root),
                            "--install-dir",
                            str(self.public),
                            "--",
                            "--force",
                        ]
                    )
                except SystemExit as exc:
                    self.assertEqual(exc.code, 0, out.getvalue())
            self.assertEqual(len(backend_calls), 3)
            self.assertEqual(
                backend_calls[-1],
                ("install", ("--prefer-offline", "--frozen-lockfile", "--force")),
            )

    @unittest.skipIf(os.name == "nt", "POSIX executable script barrier test")
    def test_post_install_spawns_verified_binary_inside_lock_before_competing_replacement(
        self,
    ):
        tool = self.declare(
            {
                "playwright": {
                    "install": "pnpm",
                    "post_install_args": ["install-deps"],
                }
            }
        )["playwright"]
        entry = self.public / "bin/playwright"
        v1_file = self.public / "versions/1.0/playwright"
        v2_file = self.public / "versions/2.0/playwright"
        replaced_barrier = self.root / "replaced"
        v1_script = (
            "#!/bin/sh\n"
            "echo verified-v1-started\n"
            f"i=0; while [ ! -f {tools.shlex.quote(str(replaced_barrier))} ]; do\n"
            "  i=$((i + 1)); if [ $i -gt 500 ]; then exit 98; fi\n"
            "  sleep 0.01\n"
            "done\n"
            "echo verified-v1-finished\n"
        )
        v2_file.parent.mkdir(parents=True, exist_ok=True)
        v2_file.write_text("#!/bin/sh\necho hijacked-v2\nexit 42\n", encoding="utf-8")
        v2_file.chmod(0o755)

        def fake_change(*_args, **_kwargs):
            v1_file.parent.mkdir(parents=True, exist_ok=True)
            v1_file.write_text(v1_script, encoding="utf-8")
            v1_file.chmod(0o755)
            entry.parent.mkdir(parents=True, exist_ok=True)
            entry.unlink(missing_ok=True)
            entry.symlink_to(v1_file)

        def fake_owned(*_args, **_kwargs):
            return entry if entry.is_file() else None

        contended = threading.Event()
        replacer_errors = []

        def competing_replace():
            try:
                while True:
                    try:
                        with tools.tool_lock(
                            tool.name,
                            tool.command,
                            tools.canonicalize_name(tool.package),
                        ):
                            staged = entry.with_name("playwright.next")
                            staged.unlink(missing_ok=True)
                            staged.symlink_to(v2_file)
                            os.replace(staged, entry)
                            replaced_barrier.touch()
                            return
                    except WorkspaceError:
                        contended.set()
                        time.sleep(0.002)
            except BaseException as exc:  # pragma: no cover - surfaced via assertion
                replacer_errors.append(exc)
                replaced_barrier.touch()

        real_report_active = tools.report_active
        real_popen = subprocess.Popen
        spawn_locked_checks = []
        replacer_thread = threading.Thread(target=competing_replace, daemon=True)

        def checked_popen(*args, **kwargs):
            with self.assertRaisesRegex(WorkspaceError, "another tool operation"):
                with tools.tool_lock(
                    tool.name,
                    tool.command,
                    tools.canonicalize_name(tool.package),
                ):
                    pass
            spawn_locked_checks.append(args[0])
            return real_popen(*args, **kwargs)

        def report_and_arm_competitor(*args, **kwargs):
            real_report_active(*args, **kwargs)
            replacer_thread.start()
            self.assertTrue(
                contended.wait(timeout=5),
                "competitor did not observe held tool_lock before hook launch",
            )

        events = []
        with (
            patch.object(tools.shutil, "which", return_value="pnpm"),
            patch.object(tool_packages, "change_package", side_effect=fake_change),
            patch.object(tool_packages, "owned_entry", side_effect=fake_owned),
            patch.object(
                tools,
                "probe",
                side_effect=lambda _t, p: Status(
                    p, tools.upstream_version("1.55.0"), "available"
                ),
            ),
            patch.object(tools, "report_active", side_effect=report_and_arm_competitor),
            patch.object(tools.subprocess, "Popen", side_effect=checked_popen),
            patch.object(sys.stdin, "isatty", return_value=False),
        ):
            tools.manage_tool(
                tool,
                "install",
                install_dir=str(self.public),
                post_install=True,
                retry_options=(),
                progress=events.append,
            )

        replacer_thread.join(timeout=5)
        self.assertFalse(replacer_thread.is_alive())
        self.assertEqual(replacer_errors, [])
        self.assertEqual(len(spawn_locked_checks), 1)
        self.assertTrue(replaced_barrier.is_file())
        messages = [e.message for e in events]
        self.assertIn("verified-v1-started", messages)
        self.assertIn("verified-v1-finished", messages)
        self.assertNotIn("hijacked-v2", messages)
        self.assertEqual(entry.resolve(), v2_file.resolve())

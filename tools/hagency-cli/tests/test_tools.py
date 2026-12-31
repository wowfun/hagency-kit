import contextlib
import io
import json
import os
import shutil
import sqlite3
import sys
import tempfile
import unittest
from tests.support import IsolatedConfig
from pathlib import Path
from unittest.mock import patch

from packaging.version import Version

from hagency_cli.cli import main
from hagency_cli.workspace import ffmpeg_portable, tool_native, tool_packages, tool_state
from hagency_cli.workspace.config import read_toml, write_toml
from hagency_cli.workspace.errors import WorkspaceError
from hagency_cli.workspace.operations.tools import manage_tool
from hagency_cli.workspace.tool_catalog import Status, catalog, effective_tools, probe


class ToolTests(IsolatedConfig, unittest.TestCase):
    def test_workspace_rg_uses_native_ripgrep_packages(self):
        tool = effective_tools({"tool": {"rg": {"package": "ripgrep"}}})["rg"]
        self.assertEqual(tool.command, "rg")
        self.assertEqual(
            tool_native.package_id(tool, "winget"), "BurntSushi.ripgrep.MSVC"
        )
        for method in ("brew", "apt", "dnf", "pacman"):
            with self.subTest(method=method):
                self.assertEqual(tool_native.package_id(tool, method), "ripgrep")

    def test_gh_uses_native_packages_and_winget_user_scope(self):
        gh = effective_tools({"tool": {"gh": {}}})["gh"]
        self.assertEqual(gh.command, "gh")
        self.assertEqual(gh.package, "gh")
        self.assertEqual(tool_native.package_id(gh, "winget"), "GitHub.cli")
        self.assertEqual(tool_native.package_id(gh, "pacman"), "github-cli")
        for method in ("brew", "apt", "dnf"):
            with self.subTest(method=method):
                self.assertEqual(tool_native.package_id(gh, method), "gh")

    def test_winget_change_native_scopes_managed_root_operations_to_user(self):
        tool = effective_tools({"tool": {"gh": {"install": "winget"}}})["gh"]
        with patch.object(tool_native, "process") as run:
            for action, installed, root, expected_scope, expected_location in (
                ("install", False, self.root, True, True),
                ("upgrade", True, self.root, True, False),
                ("uninstall", True, self.root, True, False),
                ("upgrade", True, None, False, False),
                ("uninstall", True, None, False, False),
            ):
                with self.subTest(action=action, root=bool(root)):
                    tool_native.change_native(
                        tool, "winget", root, action, "2.106.1", (), installed=installed
                    )
                    argv = run.call_args.args[0]
                    self.assertIn("GitHub.cli", argv)
                    self.assertEqual("--scope" in argv, expected_scope)
                    if expected_scope:
                        self.assertEqual(argv[argv.index("--scope") + 1], "user")
                    self.assertEqual("--location" in argv, expected_location)
                    if expected_location:
                        self.assertEqual(
                            argv[argv.index("--location") + 1], str(self.root / "gh")
                        )

    def test_native_package_install_uses_the_terminal_for_sudo_authentication(self):
        tool = effective_tools({"tool": {"demo": {}}}, {})["demo"]
        with (
            patch.object(os, "geteuid", return_value=1000, create=True),
            patch.object(tool_native.shutil, "which", return_value="/usr/bin/sudo"),
            patch.object(tool_native, "process") as run,
            patch.object(sys.stdin, "isatty") as tty,
        ):
            for interactive in (True, False):
                tty.return_value = interactive
                tool_native.change_native(tool, "apt", None, "install", "2.0", ())
                command = run.call_args.args[0]
                self.assertEqual(command[0], "sudo")
                self.assertEqual("-n" in command, not interactive)
                self.assertIn("demo=2.0", command)

    def test_uv_receipt_requires_all_configured_extras(self):
        tool = effective_tools(
            {"tool": {"demo": {"package": "demo[pdf,docx,pptx]", "install": "uv"}}}, {}
        )["demo"]
        path = self.root / "demo/uv-receipt.toml"
        path.parent.mkdir()
        with patch.object(tool_packages, "process") as run:
            run.return_value.stdout = str(self.root)
            for extras, expected in ((["pdf"], False), (["pptx", "pdf", "docx"], True)):
                path.write_text(
                    '[tool]\nrequirements = [{ name = "demo", extras = '
                    + json.dumps(extras)
                    + " }]"
                )
                self.assertEqual(tool_packages.uv_has_extras(tool, None), expected)

    def test_reported_versions_keep_prerelease_and_postrelease_qualifiers(self):
        from hagency_cli.workspace.tool_catalog import upstream_version

        for banner, expected in (
            ("demo version 1.2.dev3", "1.2.dev3"),
            ("demo 1.2.post1", "1.2.post1"),
            ("demo version 2", "2"),
            ("ffmpeg version 7:6.1.1-3ubuntu5", "6.1.1"),
            ("gh version 2.106.1 (2026-12-04)", "2.106.1"),
        ):
            with self.subTest(banner=banner):
                self.assertEqual(upstream_version(banner), Version(expected))

    def test_failed_command_is_unavailable_without_a_version_constraint(self):
        tool = effective_tools(
            {
                "tool": {
                    "demo": {"version_args": ["-c", "raise RuntimeError('broken')"]}
                }
            },
            {},
        )["demo"]
        self.assertEqual(probe(tool, Path(sys.executable)).status, "unavailable")

    @unittest.skipUnless(os.name == "nt", "Windows user PATH and installation roots")
    def test_windows_path_registration_and_unavailable_drive(self):
        import uuid
        import winreg

        from hagency_cli.workspace.tool_state import expose_windows, windows_root

        base = "Software\\HagencyTest-" + uuid.uuid4().hex
        with winreg.CreateKey(winreg.HKEY_CURRENT_USER, base) as sandbox:
            self.addCleanup(winreg.DeleteKey, winreg.HKEY_CURRENT_USER, base)
            self.addCleanup(
                winreg.DeleteKey, winreg.HKEY_CURRENT_USER, base + "\\Environment"
            )
            with patch.object(winreg, "HKEY_CURRENT_USER", sandbox):
                expose_windows(self.root)
                expose_windows(self.root)
                with winreg.OpenKey(sandbox, "Environment") as key:
                    self.assertEqual(
                        winreg.QueryValueEx(key, "Path")[0], str(self.root)
                    )
        with (
            patch.object(Path, "is_dir", return_value=False),
            patch.dict(os.environ, {"XDG_DATA_HOME": str(self.root)}),
        ):
            self.assertEqual(windows_root(True), self.root / "hagency/tools")

    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        self.root = Path(temp.name)
        self.registry = self.root / ".agents/config/hagency/config.toml"
        self.profile = self.root / ".agents/config/hagency/profiles/dev/config.toml"
        self.profile.parent.mkdir(parents=True)
        write_toml(
            self.registry,
            {"tool": {"demo": {"install": ["npm"], "install_args": ["--flag", "a b"]}}},
        )
        write_toml(self.profile, {"name": "dev"})
        env = patch.dict(os.environ, {
            "XDG_STATE_HOME": str(self.root / "state"),
            "PATH": os.pathsep.join((str(Path(sys.executable).parent), os.environ.get("PATH", ""))),
        })
        env.start()
        self.addCleanup(env.stop)

    def cli(self, *args, code=0):
        buf = io.StringIO()
        with contextlib.redirect_stdout(buf), contextlib.redirect_stderr(buf):
            try:
                main([*args, "--root", str(self.root)])
                actual = 0
            except SystemExit as exc:
                actual = exc.code
        self.assertEqual(actual, code, buf.getvalue())
        return buf.getvalue()

    def test_aliases_config_edits_and_inheritance_survive_other_writers(self):
        self.cli("tool", "a", "demo", "--version", ">=1,<3", "--profile", "dev")
        tool = catalog(self.root, "dev")["demo"]
        self.assertEqual(tool.methods, ("npm",))
        self.assertEqual(tool.install_args, ("--flag", "a b"))
        self.assertTrue(tool.accepts(Version("1.0")))
        self.assertFalse(tool.accepts(Version("3")))
        write_toml(self.profile, {**read_toml(self.profile), "description": "edited"})
        self.cli("source", "a", "here", "--path", str(self.root))
        self.assertEqual(catalog(self.root, "dev")["demo"], tool)
        self.cli("tool", "rm", "demo", "--profile", "dev")
        self.assertEqual(catalog(self.root, "dev"), {})
        self.assertIn("demo", catalog(self.root, None))
        self.cli("tool", "a", "demo", "--profile", "dev")
        self.assertIn("demo", catalog(self.root, "dev"))
        self.cli("tool", "a", "extra", "--profile", "dev", "--install", "uv")
        self.cli("tool", "rm", "extra", "--profile", "dev")
        self.assertNotIn("extra", read_toml(self.profile)["tool"])

    def test_post_install_args_cli_inheritance_override_and_validation(self):
        self.cli(
            "tool",
            "a",
            "playwright",
            "-i",
            "pnpm",
            "-i",
            "npm",
            "--post-install-arg",
            "install-deps",
            "--post-install-arg",
            "chromium",
        )
        self.assertEqual(
            catalog(self.root, None)["playwright"].post_install_args,
            ("install-deps", "chromium"),
        )
        self.cli("tool", "a", "playwright", "--profile", "dev", "--version", ">=1.50")
        self.assertEqual(
            catalog(self.root, "dev")["playwright"].post_install_args,
            ("install-deps", "chromium"),
        )
        write_toml(
            self.profile,
            {"name": "dev", "tool": {"playwright": {"post_install_args": []}}},
        )
        self.assertEqual(catalog(self.root, "dev")["playwright"].post_install_args, ())
        for bad in ("install-deps", ["ok", "bad\0arg"]):
            with self.assertRaisesRegex(WorkspaceError, "post_install_args"):
                effective_tools({"tool": {"demo": {"post_install_args": bad}}})
        self.assertIn(
            "no post_install_args configured",
            self.cli("tool", "i", "demo", "--post-install", "--dry-run", code=1),
        )
        with patch("hagency_cli.commands.tool.manage_tool") as manage:
            self.cli("tool", "i", "playwright", "--post-install")
            self.assertTrue(manage.call_args.kwargs["post_install"])

    def test_explicit_profile_tools_and_dry_run(self):
        with patch("hagency_cli.workspace.operations.tools.manage_tool") as manage:
            for action in ("apply", "install", "i"):
                self.cli("c", action, "-P", "dev", "--dry-run", "--dir", str(self.root))
            manage.assert_not_called()
            self.cli("c", "i", "-P", "dev", "-T", "--dry-run", "--install-dir", "my tools")
            self.assertEqual(manage.call_count, 1)
            self.assertEqual(manage.call_args.args[0].name, "demo")
            self.assertTrue(manage.call_args.kwargs["dry_run"])
            self.assertEqual(manage.call_args.kwargs["install_dir"], "my tools")
        self.cli("c", "init", "-P", "profile-created")
        self.assertTrue(
            (self.profile.parents[1] / "profile-created/config.toml").is_file()
        )

    def test_passthrough_and_upgrade_aliases(self):
        with patch("hagency_cli.commands.tool.manage_tool") as manage:
            for action in ("install", "i", "upgrade", "update", "u"):
                try:
                    main(
                        [
                            "tool",
                            action,
                            "demo",
                            "--root",
                            str(self.root),
                            "--",
                            "--index",
                            "two words",
                            "--foo=bar",
                        ]
                    )
                except SystemExit as e:
                    self.assertEqual(e.code, 0)
                self.assertEqual(
                    manage.call_args.args[1],
                    "install" if action in {"i", "install"} else "upgrade",
                )
                self.assertEqual(
                    manage.call_args.kwargs["extra"],
                    ("--index", "two words", "--foo=bar"),
                )

    def test_check_reports_detected_versions_and_missing_executables(self):
        command = Path(sys.executable).stem
        write_toml(
            self.registry,
            {
                "tool": {
                    "hgc-missing-tool-test": {"install": "uv"},
                    "demo": {
                        "command": command,
                        "version": ">=1,<2",
                        "version_args": ["-c", "print('1.4.0')"],
                        "install": ["pnpm", "npm"],
                        "package": "demo-cli",
                    },
                }
            },
        )
        output = self.cli("tool", "check", code=1)
        self.assertRegex(output, r"hgc-missing-tool-test\s+missing")
        self.assertRegex(output, r"demo\s+ok\s+1\.4\.0")
        self.assertIn(str(Path(shutil.which(command)).absolute()), output)
        with patch(
            "hagency_cli.workspace.operations.tools.probe", wraps=probe
        ) as detect:
            self.assertNotIn(
                "hgc-missing", self.cli("tool", "check", "demo", "--strict")
            )
            detect.assert_called_once()

    def test_list_profile_uses_effective_constraints_and_enabled_tools(self):
        write_toml(
            self.registry,
            {
                "tool": {
                    "demo": {
                        "command": Path(sys.executable).stem,
                        "version_args": ["-c", "print('2.0')"],
                    },
                    "disabled": {},
                }
            },
        )
        for version_args, required, heading, code in (
            (["-c", "print('2.0')"], "<2", "version-mismatch", 1),
            (["-c", "print('unknown')"], "<2", "version-unknown", 1),
            (["-c", "print('unknown')"], "*", "ok", 0),
            (["-c", "raise SystemExit(1)"], "<2", "unavailable", 1),
        ):
            with self.subTest(args=version_args, required=required):
                write_toml(
                    self.profile,
                    {
                        "name": "dev",
                        "tool": {
                            "disabled": {"enabled": False},
                            "demo": {"version": required, "version_args": version_args},
                        },
                    },
                )
                output = self.cli(
                    "tool", "check", "--profile", "dev", "--strict", code=code
                )
                self.assertNotIn("disabled", output)
                self.assertEqual(output.splitlines()[1].split()[1], heading)
                if code:
                    self.assertIn(f"configured_version: {required}", output)
                else:
                    self.assertNotIn("configured_version:", output)

    def test_list_displays_effective_defaults(self):
        write_toml(self.registry, {"tool": {"uv": {"install": "uv", "version": "*"}}})
        with patch.dict(os.environ, {"PATH": str(self.root)}):
            self.assertEqual(
                self.cli("tool", "ls", "uv"),
                "uv\n    command: uv\n    configured_version: *\n    install: uv\n    package: uv\n",
            )

    def test_list_shows_effective_configuration_without_running_tools(self):
        write_toml(
            self.profile,
            {"tool": {"demo": {"version": "<2"}, "extra": {"install": "uv"}}},
        )
        record = tool_state.Receipt(
            "demo", "", "npm", "demo", str(self.root / "missing"), None
        )
        with tool_state.receipts(True) as db:
            tool_state.remember(db, record)
        with patch(
            "subprocess.Popen", side_effect=AssertionError("unexpected subprocess")
        ):
            output = self.cli("tool", "list")
            self.assertIn(f"recorded: {record.path} (npm)", output)
            self.assertNotIn("extra", output)
            self.assertIn("configured_version: <2", self.cli("tool", "ls", "-P", "dev"))
            self.assertNotIn("demo", self.cli("tool", "ls", "extra", "-P", "dev"))
            self.assertIn(
                "not in the effective catalog",
                self.cli("tool", "ls", "extra", code=1),
            )
            for flag in ("--no-probe", "--strict"):
                self.assertIn(flag, self.cli("tool", "ls", flag, code=2))

    def test_list_unknown_probe_status_does_not_claim_detection(self):
        with (
            patch(
                "hagency_cli.workspace.operations.tools.probe",
                return_value=Status(None, None, "new-failure"),
            ),
            patch(
                "hagency_cli.workspace.operations.tools.active_path",
                return_value=Path(sys.executable),
            ),
        ):
            self.assertIn("new-failure", self.cli("tool", "check", code=1))

    def test_empty_catalog_and_invalid_config(self):
        write_toml(self.registry, {})
        self.assertEqual(self.cli("tool", "list"), "")
        self.assertIn(
            "not in the effective catalog", self.cli("tool", "ls", "other", code=1)
        )
        write_toml(self.registry, {"tool": {"demo": {"version": "invalid"}}})
        self.assertIn("invalid tool version range", self.cli("tool", "ls", code=1))
        self.assertIn("invalid tool version range", self.cli("tool", "check", code=1))

    def test_missing_receipts_are_scoped_to_selected_declarations(self):
        entry = str(self.root / "gone")
        with tool_state.receipts(True) as db:
            for name in ("demo", "removed"):
                tool_state.remember(
                    db,
                    tool_state.Receipt(name, str(self.root), "npm", name, entry, None),
                )
        output = self.cli("tool", "check", code=1)
        self.assertIn("receipt-missing", output)
        self.assertNotIn("removed", output)
        self.assertNotIn("--forget", output)
        for options in (("demo",), ("-P", "dev"), ("--install-dir", str(self.root))):
            self.assertNotIn("removed", self.cli("tool", "check", *options, code=1))

    def test_profile_only_receipt_does_not_fail_strict_workspace_check(self):
        write_toml(
            self.registry, {"tool": {"alpha": {"command": Path(sys.executable).stem}}}
        )
        write_toml(self.profile, {"tool": {"beta": {"install": "uv"}}})
        with tool_state.receipts(True) as db:
            tool_state.remember(
                db,
                tool_state.Receipt(
                    "beta", "", "uv", "beta", str(self.root / "gone"), None
                ),
            )
        self.assertNotIn("beta", self.cli("tool", "check", "--strict"))
        self.assertIn("receipt-missing", self.cli("tool", "check", "-P", "dev", code=1))

    def test_receipt_writes_validate_and_scoped_reads_respect_sqlite_limit(self):
        with tool_state.receipts(True) as db:
            with self.assertRaisesRegex(WorkspaceError, "absolute installation paths"):
                tool_state.remember(
                    db, tool_state.Receipt("bad", "", "uv", "bad", "relative", None)
                )
            for name in ("one", "two", "three", "other"):
                tool_state.remember(
                    db,
                    tool_state.Receipt(
                        name, "", "uv", name, str(self.root / name), None
                    ),
                )
        with tool_state.receipts(False) as db:
            db.setlimit(sqlite3.SQLITE_LIMIT_VARIABLE_NUMBER, 2)
            result = tool_state.list_receipts(db, ["three", "one", "two", "one"])
            self.assertEqual([r.name for r in result], ["one", "three", "two"])

    def test_checks_ignore_other_scopes_and_isolate_malformed_receipts(self):
        write_toml(
            self.registry,
            {"tool": {"good": {"command": Path(sys.executable).stem}, "bad": {}}},
        )
        with tool_state.receipts(True) as db:
            db.execute(
                "INSERT INTO installs(name,root,method,package,path) VALUES(?,?,?,?,?)",
                ("bad", "", "npm", "bad", None),
            )
            db.execute(
                "INSERT INTO installs(name,root,method,package,path) VALUES(?,?,?,?,CAST(x'80' AS TEXT))",
                ("bad", str(self.root), "uv", "bad"),
            )
            tool_state.remember(
                db,
                tool_state.Receipt(
                    "another-workspace", "", "uv", "other", str(sys.executable), None
                ),
            )
        self.assertRegex(self.cli("tool", "check", "good", "--strict"), r"good\s+ok")
        output = self.cli("tool", "check", code=1)
        self.assertRegex(output, r"good\s+ok")
        self.assertEqual(output.count("error: invalid-receipt:"), 2)
        self.assertNotIn("another-workspace", output)
        self.assertIn("invalid-receipt", self.cli("tool", "list"))
        with self.assertRaisesRegex(WorkspaceError, "invalid installation receipt"):
            from hagency_cli.workspace.operations.tools import choose_receipt

            choose_receipt("bad", None)

    def test_native_path_outside_exact_install_root_is_not_missing_or_probed(self):
        write_toml(
            self.registry,
            {
                "tool": {
                    "native": {
                        "command": Path(sys.executable).stem,
                        "install": "winget",
                    }
                }
            },
        )
        with (
            patch.object(tool_native, "owned_entry", return_value=Path(sys.executable)),
            patch(
                "hagency_cli.workspace.operations.tools.probe",
                side_effect=AssertionError("out of scope"),
            ),
        ):
            output = self.cli(
                "tool", "check", "--install-dir", str(self.root), "--strict"
            )
        self.assertIn("outside-install-dir", output)
        self.assertNotIn("missing", output)

    def test_check_checksum_before_probing_recorded_binary(self):
        write_toml(self.registry, {"tool": {"ffmpeg": {}}})
        entry = ffmpeg_portable.destination(self.root)
        entry.parent.mkdir()
        entry.write_bytes(b"modified")
        with tool_state.receipts(True) as db:
            tool_state.remember(
                db,
                tool_state.Receipt(
                    "ffmpeg", str(self.root), "portable", "ffmpeg", str(entry), "old"
                ),
            )
        with patch(
            "hagency_cli.workspace.operations.tools.probe",
            side_effect=AssertionError("unverified binary"),
        ):
            self.assertIn(
                "checksum-mismatch",
                self.cli("tool", "check", "--install-dir", str(self.root), code=1),
            )

    def test_check_reports_missing_extras_shadowing_age_and_upstream(self):
        write_toml(
            self.registry, {"tool": {"demo": {"install": "uv", "package": "demo[x]"}}}
        )
        entry = self.root / "entry"
        entry.touch()
        os.utime(entry, (1000000000, 1000000000))
        with tool_state.receipts(True) as db:
            tool_state.remember(
                db,
                tool_state.Receipt(
                    "demo", str(self.root), "uv", "demo[x]", str(entry), None
                ),
            )
        with (
            patch(
                "hagency_cli.workspace.operations.tools.active_path",
                return_value=Path(sys.executable),
            ),
            patch.object(tool_packages, "owned_entry", return_value=entry),
            patch.object(
                tool_packages,
                "uv_receipt",
                return_value=(self.root, {"requirements": [{"name": "demo"}]}),
            ),
            patch(
                "hagency_cli.workspace.operations.tools.probe",
                return_value=Status(entry, Version("1"), "available"),
            ),
            patch.object(
                tool_packages, "compatible_version", return_value="2.0"
            ) as upstream,
        ):
            args = (
                "tool",
                "check",
                "--install-dir",
                str(self.root),
                "--stale-days",
                "10",
            )
            self.cli(*args, code=1)
            upstream.assert_not_called()
            output = self.cli(*args, "--remote", code=1)
            for status in ("extras-missing", "shadowed", "stale", "outdated"):
                self.assertIn(status, output)

    def test_remote_backends_choose_highest_compatible_stable_metadata(self):
        tool = effective_tools(
            {"tool": {"demo": {"install": ["npm", "pnpm"], "version": "<3"}}}
        )["demo"]
        for method in ("npm", "pnpm"):
            with patch.object(
                tool_packages, "query_json", return_value=["1", "2", "2.9rc1", "3"]
            ) as query:
                self.assertEqual(tool_packages.compatible_version(tool, method), "2")
                self.assertEqual(
                    query.call_args.args[0],
                    [method, "view", "demo", "versions", "--json"],
                )
        with patch.object(tool_native, "candidates", return_value=["1", "2", "3"]):
            self.assertEqual(tool_native.compatible(tool, "brew"), "2")
        with (
            patch.object(
                ffmpeg_portable, "_builds", return_value=iter([("2", "archive")])
            ),
            patch.object(
                ffmpeg_portable,
                "fetch",
                side_effect=AssertionError("no archive download"),
            ),
        ):
            self.assertEqual(ffmpeg_portable.compatible_version(tool), "2")

    def test_remote_check_without_applicable_installer_is_advisory(self):
        command = Path(sys.executable).stem
        write_toml(
            self.registry, {"tool": {"demo": {"command": command, "install": "winget"}}}
        )
        with patch(
            "hagency_cli.workspace.operations.tools.ToolInstallerRegistry.available_backends",
            return_value=[],
        ):
            for strict, code in (([], 0), (["--strict"], 1)):
                result = self.cli("tool", "check", "--remote", *strict, code=code)
                self.assertIn("warning: upstream-unknown:", result)
                self.assertIn(str(Path(shutil.which(command)).absolute()), result)
                self.assertLess(
                    result.splitlines()[0].index("Upstream"),
                    result.splitlines()[0].index("Path"),
                )

    def test_failed_upstream_query_still_reports_detected_version(self):
        entry = Path(sys.executable)
        write_toml(
            self.registry, {"tool": {"demo": {"install": "uv", "command": entry.stem}}}
        )
        with tool_state.receipts(True) as db:
            tool_state.remember(
                db, tool_state.Receipt("demo", "", "uv", "demo", str(entry), None)
            )
        with (
            patch.object(tool_packages, "owned_entry", return_value=entry),
            patch.object(
                tool_packages,
                "compatible_version",
                side_effect=WorkspaceError("registry offline"),
            ),
        ):
            result = self.cli("tool", "check", "--remote", code=1)
            self.assertIn("error: remote-error: registry offline", result)
            self.assertRegex(result, r"demo\s+remote-error\s+3\.\d+")

    def test_unrecognized_external_executable_is_never_uninstalled(self):
        tool = effective_tools(
            {
                "tool": {
                    "demo": {"command": Path(sys.executable).stem, "install": ["uv"]}
                }
            },
            {},
        )["demo"]
        with (
            patch.object(tool_packages, "owned_entry", return_value=None),
            patch.object(tool_packages, "change_package") as change,
        ):
            with self.assertRaisesRegex(WorkspaceError, "no installation owned"):
                manage_tool(tool, "uninstall")
            change.assert_not_called()

    @unittest.skipIf(os.name == "nt", "POSIX pnpm command shim")
    def test_pnpm_quoted_shell_shim_ownership(self):
        directory = self.root / "package dir"
        directory.mkdir()
        (directory / "package.json").write_text(
            json.dumps({"name": "demo", "bin": "cli.js"})
        )
        (directory / "cli.js").touch()
        bin_dir = self.root / "bin"
        bin_dir.mkdir()
        shim = bin_dir / "demo"
        shim.write_text(
            """#!/bin/sh\nexec node "$basedir_abs"/'../package dir/cli.js' "$@"\n"""
        )
        tool = catalog(self.root, None)["demo"]
        with (
            patch.object(
                tool_packages,
                "query_json",
                return_value=[{"dependencies": {"demo": {"path": str(directory)}}}],
            ),
            patch.object(tool_packages, "process") as process,
        ):
            process.return_value.stdout = str(bin_dir)
            self.assertEqual(tool_packages.owned_entry(tool, "pnpm", None), shim)
            shim.write_text("#!/bin/sh\nexec unrelated\n")
            self.assertIsNone(tool_packages.owned_entry(tool, "pnpm", None))

    def test_tool_dependencies_validation_inheritance_and_profile_masking(self):
        for bad, pattern in (
            (123, "depends_on must be an array of strings"),
            (["ok", "bad\0"], "depends_on must be an array of strings"),
            (["../bad"], "invalid dependency name"),
            (["demo"], "cannot depend on itself"),
            (["missing"], "unknown dependency 'missing'"),
        ):
            with self.subTest(bad=bad):
                with self.assertRaisesRegex(WorkspaceError, pattern):
                    effective_tools({"tool": {"demo": {"depends_on": bad}}})

        with self.assertRaisesRegex(
            WorkspaceError, r"tool dependency cycle: a -> b -> c -> a"
        ):
            effective_tools(
                {
                    "tool": {
                        "x": {"depends_on": ["a"]},
                        "a": {"depends_on": ["b"]},
                        "b": {"depends_on": "c"},
                        "c": {"depends_on": ["a"]},
                    }
                }
            )

        deduped = effective_tools(
            {
                "tool": {
                    "base": {},
                    "extra": {},
                    "app": {"depends_on": ["extra", "base", "extra"]},
                }
            }
        )["app"]
        self.assertEqual(deduped.depends_on, ("extra", "base"))

        self.cli("tool", "a", "ffmpeg")
        self.cli(
            "tool",
            "a",
            "yt-dlp",
            "-i",
            "uv",
            "--package",
            "yt-dlp[default]",
            "--depends-on",
            "ffmpeg",
        )
        self.assertEqual(catalog(self.root, None)["yt-dlp"].depends_on, ("ffmpeg",))
        ls_yt = self.cli("tool", "ls", "yt-dlp")
        self.assertIn("    depends_on: ffmpeg\n", ls_yt)
        self.assertNotIn("depends_on:", self.cli("tool", "ls", "ffmpeg"))

        # Base-layer physical deletion of a depended-on tool is rejected.
        self.assertIn(
            "unknown dependency 'ffmpeg'",
            self.cli("tool", "rm", "ffmpeg", code=1),
        )

        # Profile masking (`enabled = false`) is allowed and skips the masked dependency.
        self.cli("tool", "rm", "ffmpeg", "-P", "dev")
        self.assertNotIn("ffmpeg", catalog(self.root, "dev"))
        self.assertEqual(catalog(self.root, "dev")["yt-dlp"].depends_on, ())
        self.assertNotIn("depends_on:", self.cli("tool", "ls", "yt-dlp", "-P", "dev"))
        self.assertEqual(catalog(self.root, None)["yt-dlp"].depends_on, ("ffmpeg",))

        # Child profile dependency also prevents base-layer physical deletion.
        media = self.root / ".agents/config/hagency/profiles/media/config.toml"
        media.parent.mkdir(parents=True)
        write_toml(
            media,
            {"name": "media", "tool": {"transcoder": {"depends_on": ["demo"]}}},
        )
        self.assertIn(
            "profile media: tool transcoder: unknown dependency 'demo'",
            self.cli("tool", "rm", "demo", code=1),
        )

        # Profile array override with empty list clears inherited dependencies.
        write_toml(
            self.profile,
            {"name": "dev", "tool": {"yt-dlp": {"depends_on": []}}},
        )
        self.assertEqual(catalog(self.root, "dev")["yt-dlp"].depends_on, ())

    def test_tool_check_expands_dependencies_and_respects_no_deps(self):
        command = Path(sys.executable).stem
        write_toml(
            self.registry,
            {
                "tool": {
                    "other": {"install": "uv", "command": "hgc-unrelated-missing"},
                    "app": {
                        "command": command,
                        "version_args": ["-c", "print('1.0.0')"],
                        "depends_on": ["mid1", "mid2"],
                    },
                    "mid1": {
                        "command": command,
                        "version_args": ["-c", "print('1.0.0')"],
                        "depends_on": ["base"],
                    },
                    "mid2": {
                        "command": command,
                        "version_args": ["-c", "print('1.0.0')"],
                        "depends_on": ["base"],
                    },
                    "base": {"install": "uv", "command": "hgc-base-missing"},
                }
            },
        )
        expanded = self.cli("tool", "check", "app", code=1)
        rows = [
            line.split()[0]
            for line in expanded.splitlines()[1:]
            if line and not line.startswith((" ", "Checked "))
        ]
        self.assertEqual(rows, ["base", "mid1", "mid2", "app"])
        self.assertNotIn("other", rows)

        only_app = self.cli("tool", "check", "app", "--no-deps")
        only_rows = [
            line.split()[0]
            for line in only_app.splitlines()[1:]
            if line and not line.startswith((" ", "Checked "))
        ]
        self.assertEqual(only_rows, ["app"])

        # Masking `base` in profile skips it automatically during `tool check app -P dev`.
        write_toml(
            self.profile,
            {"name": "dev", "tool": {"base": {"enabled": False}}},
        )
        masked = self.cli("tool", "check", "app", "-P", "dev")
        masked_rows = [
            line.split()[0]
            for line in masked.splitlines()[1:]
            if line and not line.startswith((" ", "Checked "))
        ]
        self.assertEqual(masked_rows, ["mid1", "mid2", "app"])

    def test_tool_install_upgrade_uninstall_and_post_install_dependency_orchestration(
        self,
    ):
        write_toml(
            self.registry,
            {
                "tool": {
                    "yt-dlp": {
                        "install": "uv",
                        "depends_on": ["ffmpeg"],
                        "post_install_args": ["--version"],
                    },
                    "ffmpeg": {"post_install_args": ["-buildconf"]},
                    "plain": {"install": "uv", "depends_on": ["ffmpeg"]},
                }
            },
        )
        fake_ffmpeg = self.root / "custom-ffmpeg-bin" / "ffmpeg"
        with patch("hagency_cli.commands.tool.manage_tool") as manage:
            # Target without post_install_args fails upfront before touching dependencies.
            self.assertIn(
                "plain: no post_install_args configured",
                self.cli("tool", "i", "plain", "--post-install", code=1),
            )
            manage.assert_not_called()

            # Default install runs dependency first without passthrough extra or post_install,
            # and forwards dependency bin directory to target via extra_path_dirs.
            manage.side_effect = [fake_ffmpeg, None]
            with self.assertRaises(SystemExit) as install_exit:
                main(
                    [
                        "tool",
                        "i",
                        "yt-dlp",
                        "--root",
                        str(self.root),
                        "--post-install",
                        "--",
                        "--offline",
                    ]
                )
            self.assertEqual(install_exit.exception.code, 0)
            self.assertEqual(
                [c.args[:2] for c in manage.call_args_list],
                [
                    (catalog(self.root, None)["ffmpeg"], "install"),
                    (catalog(self.root, None)["yt-dlp"], "install"),
                ],
            )
            dep_kwargs, target_kwargs = [c.kwargs for c in manage.call_args_list]
            self.assertEqual(dep_kwargs["extra"], ())
            self.assertFalse(dep_kwargs["post_install"])
            self.assertEqual(target_kwargs["extra"], ("--offline",))
            self.assertTrue(target_kwargs["post_install"])
            self.assertEqual(
                target_kwargs["extra_path_dirs"], (fake_ffmpeg.parent,)
            )

            # --no-deps installs only target.
            manage.reset_mock()
            manage.side_effect = None
            self.cli("tool", "i", "yt-dlp", "--no-deps")
            self.assertEqual(
                [c.args[0].name for c in manage.call_args_list], ["yt-dlp"]
            )

            # Default upgrade only upgrades target; --with-deps upgrades dependencies first.
            manage.reset_mock()
            self.cli("tool", "u", "yt-dlp")
            self.assertEqual(
                [(c.args[0].name, c.args[1]) for c in manage.call_args_list],
                [("yt-dlp", "upgrade")],
            )

            manage.reset_mock()
            with self.assertRaises(SystemExit) as upgrade_exit:
                main(
                    [
                        "tool",
                        "u",
                        "yt-dlp",
                        "--root",
                        str(self.root),
                        "--with-deps",
                        "--",
                        "--refresh",
                    ]
                )
            self.assertEqual(upgrade_exit.exception.code, 0)
            self.assertEqual(
                [(c.args[0].name, c.args[1]) for c in manage.call_args_list],
                [("ffmpeg", "upgrade"), ("yt-dlp", "upgrade")],
            )
            self.assertEqual(manage.call_args_list[0].kwargs["extra"], ())
            self.assertEqual(
                manage.call_args_list[1].kwargs["extra"], ("--refresh",)
            )

            # Uninstall only removes the explicitly requested tool.
            manage.reset_mock()
            self.cli("tool", "uninstall", "yt-dlp")
            self.assertEqual(
                [(c.args[0].name, c.args[1]) for c in manage.call_args_list],
                [("yt-dlp", "uninstall")],
            )

    def test_config_apply_with_tools_topological_order_and_failed_dependency_skip(
        self,
    ):
        write_toml(
            self.registry,
            {
                "tool": {
                    "app": {"install": "uv", "depends_on": ["mid"]},
                    "mid": {"install": "uv", "depends_on": ["base"]},
                    "base": {"install": "uv"},
                    "independent": {"install": "uv"},
                }
            },
        )
        with patch("hagency_cli.workspace.operations.tools.manage_tool") as manage:
            self.cli("c", "i", "-T", "--dry-run", "--dir", str(self.root))
            self.assertEqual(
                [c.args[0].name for c in manage.call_args_list],
                ["base", "mid", "app", "independent"],
            )

            manage.reset_mock()
            manage.side_effect = [WorkspaceError("network down"), None]
            out = self.cli("c", "i", "-T", "--dry-run", "--dir", str(self.root), code=1)
            self.assertEqual(
                [c.args[0].name for c in manage.call_args_list],
                ["base", "independent"],
            )
            self.assertIn("base: network down", out)
            self.assertIn("mid: skipped because dependency base failed", out)
            self.assertIn("app: skipped because dependency mid failed", out)

    def test_complete_tool_excludes_target_and_selected_dependencies(self):
        from types import SimpleNamespace
        from hagency_cli.commands.completion import complete_tool

        write_toml(
            self.registry,
            {"tool": {"ffmpeg": {}, "yt-dlp": {}, "rg": {}}},
        )
        ctx = SimpleNamespace(
            params={
                "root": str(self.root),
                "name": "yt-dlp",
                "depends_on": ["ffmpeg"],
            },
            command=SimpleNamespace(params=()),
        )
        self.assertEqual(complete_tool(ctx, ""), [("rg", "tool")])

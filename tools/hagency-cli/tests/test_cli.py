from __future__ import annotations

import contextlib
import io
import os
import shlex
import socket
import subprocess
import sys
import tempfile
import textwrap
import time
import unittest
from tests.support import IsolatedConfig
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
sys.path.insert(0, str(ROOT / "src"))

import tomllib

from typer.testing import CliRunner

import hagency_cli.commands.cleanup_render as commands_purge_render_module
import hagency_cli.commands.cleanup_ui as commands_purge_ui_module
import hagency_cli.commands.file as commands_file_module
import hagency_cli.commands.service as commands_service_module
import hagency_cli.commands.skill_ui as commands_skill_ui_module
import hagency_cli.files.cleanup.models as files_purge_models_module
import hagency_cli.files.links as files_links_module
import hagency_cli.paths as paths_module
import hagency_cli.workspace.git as workspace_git_module
import hagency_cli.workspace.operations.sources as workspace_operations_sources_module
import hagency_cli.workspace.skills as workspace_skills_module
import hagency_cli.workspace.sources as workspace_sources_module
from hagency_cli import cli
from hagency_cli.commands.shared import CommandGroup, render_event
from hagency_cli.workspace.errors import WorkspaceError
from tests.support import directory_link


class CliTests(IsolatedConfig, unittest.TestCase):
    def setUp(self) -> None:
        self.tmp = tempfile.TemporaryDirectory()
        self.root = Path(self.tmp.name) / "workbench"
        (self.root / ".agents/config/hagency/profiles" / "content").mkdir(parents=True)
        self.config_path = self.root / ".agents/config/hagency/config.toml"
        self.config_path.write_text(
            textwrap.dedent(
                """
                [defaults]
                checkout_dir = "checkouts"

                [source.local-source]
                path = "local-source"
                """
            ).lstrip(),
            encoding="utf-8",
        )
        (self.root / ".agents/config/hagency/profiles" / "content" / "config.toml").write_text(
            textwrap.dedent(
                """
                name = "content"
                """
            ).lstrip(),
            encoding="utf-8",
        )
        self.write_skill(self.root / "skills" / "local-one")
        self.write_skill(self.root / "local-source" / "nested" / "external-one")

    def tearDown(self) -> None:
        self.tmp.cleanup()

    def assert_default_skill_link(self, path: Path) -> None:
        if os.name == "nt":
            self.assertTrue(workspace_skills_module.is_junction(path), path)
        else:
            self.assertTrue(path.is_symlink(), path)

    def write_skill(self, path: Path, name: str | None = None) -> None:
        path.mkdir(parents=True, exist_ok=True)
        skill_name = name or path.name
        (path / "SKILL.md").write_text(
            textwrap.dedent(
                f"""
                ---
                name: {skill_name}
                description: Test skill.
                ---

                Test body.
                """
            ).lstrip(),
            encoding="utf-8",
        )

    def run_cli(
        self,
        *args: str,
        cwd: Path | None = None,
        expected: int = 0,
        color: bool = False,
    ) -> tuple[str, str]:
        old_cwd = Path.cwd()
        try:
            os.chdir(cwd or self.root)
            result = CliRunner().invoke(
                cli.app,
                list(args),
                prog_name="hgc",
                color=color,
                catch_exceptions=False,
            )
        finally:
            os.chdir(old_cwd)
        self.assertEqual(result.exit_code, expected, result.stderr)
        return result.stdout, result.stderr

    def complete_bash(
        self, words: str, cword: int, *, cwd: Path | None = None
    ) -> tuple[list[str], str]:
        old_cwd = Path.cwd()
        try:
            os.chdir(cwd or self.root)
            result = CliRunner().invoke(
                cli.app,
                [],
                prog_name="hgc",
                color=False,
                catch_exceptions=False,
                env={
                    "_HGC_COMPLETE": "complete_bash",
                    "COMP_WORDS": words,
                    "COMP_CWORD": str(cword),
                },
            )
        finally:
            os.chdir(old_cwd)
        self.assertEqual(result.exit_code, 0, result.stderr)
        return [line for line in result.stdout.splitlines() if line], result.stderr

    def run_main(
        self, *args: str, cwd: Path | None = None, expected: int = 0
    ) -> tuple[str, str]:
        stdout = io.StringIO()
        stderr = io.StringIO()
        old_cwd = Path.cwd()
        code = 0
        try:
            os.chdir(cwd or self.root)
            with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                try:
                    cli.main(args)
                except SystemExit as exc:
                    code = exc.code if isinstance(exc.code, int) else 1
        finally:
            os.chdir(old_cwd)
        self.assertEqual(code, expected, stderr.getvalue())
        return stdout.getvalue(), stderr.getvalue()

    def read_config(self) -> dict:
        with self.config_path.open("rb") as handle:
            return tomllib.load(handle)

    def read_profile(self, name: str = "content") -> dict:
        with (self.root / ".agents/config/hagency/profiles" / name / "config.toml").open("rb") as handle:
            return tomllib.load(handle)

    def append_remote_source(self, name: str = "acme/ExamplePack") -> None:
        with self.config_path.open("a", encoding="utf-8") as handle:
            handle.write(
                textwrap.dedent(
                    f"""

                    [source."{name}".remote]
                    url = "https://example.invalid/{name}.git"
                    """
                )
            )

    def append_local_source(self, name: str) -> None:
        with self.config_path.open("a", encoding="utf-8") as handle:
            handle.write(
                textwrap.dedent(
                    f"""

                    [source.{name}]
                    path = "{name}"
                    """
                )
            )
        (self.root / name).mkdir()

    def run_git(self, cwd: Path | None, *args: str) -> str:
        result = subprocess.run(
            ["git", *args],
            cwd=cwd,
            check=True,
            text=True,
            capture_output=True,
        )
        return result.stdout.strip()

    def commit_file(self, repo: Path, content: str, message: str) -> str:
        (repo / "file.txt").write_text(content, encoding="utf-8")
        self.run_git(repo, "add", "file.txt")
        self.run_git(
            repo,
            "-c",
            "user.name=Test User",
            "-c",
            "user.email=test@example.invalid",
            "commit",
            "-m",
            message,
        )
        return self.run_git(repo, "rev-parse", "HEAD")

    def write_remote_source_config(
        self, name: str, origin: Path, *, depth: int | None = 1
    ) -> None:
        self.write_remote_sources_config({name: origin}, depth=depth)

    def write_remote_sources_config(
        self, origins: dict[str, Path], *, depth: int | None = 1
    ) -> None:
        depth_line = f"depth = {depth}\n" if depth is not None else ""
        source_lines = "\n".join(
            textwrap.dedent(
                f"""
                [source."{name}".remote]
                url = "{origin.as_uri()}"
                """
            ).strip()
            for name, origin in origins.items()
        )
        self.config_path.write_text(
            textwrap.dedent(
                f"""
                [defaults]
                checkout_dir = "checkouts"
                {depth_line}
                {source_lines}
                """
            ).lstrip(),
            encoding="utf-8",
        )

    def create_remote_source_pair(
        self, name: str, *, shallow: bool
    ) -> tuple[Path, Path]:
        origin = self.root / f"{name}-origin"
        self.run_git(None, "init", "-b", "main", str(origin))
        self.commit_file(origin, "one", "one")

        checkout = self.root / "checkouts" / name
        checkout.parent.mkdir(parents=True, exist_ok=True)
        clone_args = ["clone", "--branch", "main"]
        if shallow:
            clone_args.extend(["--depth", "1"])
        clone_args.extend([origin.as_uri(), str(checkout)])
        self.run_git(None, *clone_args)
        return origin, checkout

    def create_remote_source_checkout(
        self, name: str = "acme/ExamplePack", *, shallow: bool = True
    ) -> tuple[Path, Path]:
        origin, checkout = self.create_remote_source_pair(name, shallow=shallow)
        self.write_remote_source_config(name, origin, depth=1 if shallow else None)
        return origin, checkout

    def test_package_exposes_only_hgc_console_script(self) -> None:
        with (ROOT / "pyproject.toml").open("rb") as handle:
            project = tomllib.load(handle)["project"]

        self.assertEqual(project["scripts"], {"hgc": "hagency_cli.cli:main"})
        self.assertIn("questionary>=2.1,<3", project["dependencies"])
        for optional_pkg in ("paramiko", "aiohttp", "multidict"):
            self.assertFalse(
                any(dep.startswith(optional_pkg) for dep in project["dependencies"]),
                optional_pkg,
            )
        extras = project["optional-dependencies"]
        self.assertLessEqual({"sftp", "model-proxy", "all"}, set(extras))
        self.assertTrue(any(dep.startswith("paramiko") for dep in extras["sftp"]))
        self.assertTrue(any(dep.startswith("aiohttp") for dep in extras["model-proxy"]))
        self.assertTrue(
            any(dep.startswith("multidict") for dep in extras["model-proxy"])
        )
        all_spec = " ".join(extras["all"])
        self.assertIn("sftp", all_spec)
        self.assertIn("model-proxy", all_spec)

    def test_help_and_usage_errors_are_plain_text_with_completion_enabled(self) -> None:
        stdout, stderr = self.run_cli("--help", color=True)

        self.assertEqual(stderr, "")
        self.assertIn("--install-completion", stdout)
        self.assertIn("--show-completion", stdout)
        self.assertIn("source, s", stdout)
        self.assertIn("config, c", stdout)
        self.assertNotIn("Alias for", stdout)

        _stdout, stderr = self.run_cli(expected=2, color=True)
        self.assertIn("Missing command", stderr)
        for output in (stdout, stderr):
            self.assertNotIn("\x1b[", output)
            self.assertNotIn("╭", output)
            self.assertNotIn("│", output)
            self.assertNotIn("╰", output)

    def test_short_help_option_is_available_at_every_command_level(self) -> None:
        for args in (
            ("-h",),
            ("file", "-h"),
            ("file", "init", "-h"),
            ("file", "pack", "-h"),
            ("file", "apply", "-h"),
            ("file", "sync", "-h"),
            ("service", "-h"),
            ("service", "model-proxy", "start", "-h"),
            ("file", "-h"),
            ("file", "purge", "-h"),
            ("source", "-h"),
            ("source", "show", "-h"),
            ("c", "apply", "-h"),
        ):
            with self.subTest(args=args):
                stdout, stderr = self.run_cli(*args)
                self.assertEqual(stderr, "")
                self.assertIn("Usage:", stdout)
                self.assertIn("--help, -h", stdout)

    def test_serve_model_proxy_resolves_workspace_config_and_validates_listen_address(
        self,
    ) -> None:
        proxy_config = self.root / ".agents/config/hagency/model-proxy.toml"
        proxy_config.write_text(
            'version = 1\ndefault_provider = "openai"\n[providers.openai]\nadapter = "openai"\n',
            encoding="utf-8",
        )
        state = mock.Mock(pid=123, host="127.0.0.1", port=9876, debug=False)
        paths = mock.Mock(log=self.root / "service.log")
        with mock.patch.object(
            commands_service_module, "start_model_proxy", return_value=(state, paths)
        ) as start_mock:
            stdout, _stderr = self.run_cli(
                "service", "model-proxy", "start", "-p", "9876"
            )
        start_mock.assert_called_once_with(
            (proxy_config,), host="127.0.0.1", port=9876, debug=False
        )
        self.assertIn("started model proxy: pid 123", stdout)

        state.host = "::1"
        with mock.patch.object(
            commands_service_module, "start_model_proxy", return_value=(state, paths)
        ):
            stdout, _stderr = self.run_cli(
                "service", "model-proxy", "start", "--host", "::1"
            )
        self.assertIn("http://[::1]:9876", stdout)

        _stdout, stderr = self.run_cli("serve", "start", expected=2)
        self.assertIn("No such command", stderr)
        _stdout, stderr = self.run_cli(
            "service",
            "model-proxy",
            "restart",
            "--host",
            "0.0.0.0",
            expected=2,
        )
        self.assertIn("loopback IP address", stderr)

    def test_serve_model_proxy_config_and_root_are_mutually_exclusive(self) -> None:
        _stdout, stderr = self.run_cli(
            "service",
            "model-proxy",
            "stop",
            "--root",
            str(self.root),
            "--config",
            "proxy.toml",
            expected=2,
        )
        self.assertIn("options are mutually exclusive", stderr)

    def test_serve_stop_and_restart_dispatch_lifecycle_operations(self) -> None:
        (self.config_path.parent / "model-proxy.toml").touch()
        state = mock.Mock(pid=456, host="127.0.0.1", port=8765, debug=False)
        paths = mock.Mock(log=self.root / "service.log")
        with mock.patch.object(
            commands_service_module, "stop_model_proxy", return_value=(True, paths)
        ) as stop_mock:
            stdout, _stderr = self.run_cli("service", "model-proxy", "stop")
        stop_mock.assert_called_once_with((self.config_path.parent / "model-proxy.toml",))
        self.assertIn("stopped model proxy", stdout)

        with mock.patch.object(
            commands_service_module, "restart_model_proxy", return_value=(state, paths)
        ) as restart_mock:
            stdout, _stderr = self.run_cli("service", "model-proxy", "restart")
        restart_mock.assert_called_once_with(
            (self.config_path.parent / "model-proxy.toml",),
            host="127.0.0.1",
            port=8765,
            debug=False,
        )
        self.assertIn("restarted model proxy: pid 456", stdout)

    def test_model_proxy_debug_flag_is_forwarded_and_reports_effective_state(self):
        (self.config_path.parent / "model-proxy.toml").touch()
        state = mock.Mock(pid=123, host="127.0.0.1", port=8765, debug=True)
        paths = mock.Mock(
            log=self.root / "service.log", debug_directory=self.root / "debug"
        )
        for action in ("start", "restart"):
            with self.subTest(action=action):
                with mock.patch.object(
                    commands_service_module,
                    f"{action}_model_proxy",
                    return_value=(state, paths),
                ) as operation:
                    stdout, _ = self.run_cli(
                        "service", "model-proxy", action, "--debug"
                    )
                operation.assert_called_once_with(
                    (self.config_path.parent / "model-proxy.toml",),
                    host="127.0.0.1",
                    port=8765,
                    debug=True,
                )
                self.assertIn("debug: on", stdout)
                self.assertIn(str(paths.debug_directory), stdout)

    def test_bash_completion_includes_commands_aliases_and_options(self) -> None:
        values, stderr = self.complete_bash("hgc ", 1)
        self.assertEqual(stderr, "")
        self.assertEqual(
            values,
            [
                "ln",
                "config",
                "c",
                "source",
                "s",
                "skill",
                "tool",
                "file",
                "service",
            ],
        )

        values, _stderr = self.complete_bash("hgc ln --", 2)
        self.assertIn("--symbolic", values)

        values, _stderr = self.complete_bash("hgc file ", 2)
        self.assertEqual(
            values,
            [
                "push",
                "pull",
                "sync",
                "init",
                "pack",
                "apply",
                "rule",
                "purge",
                "clean",
            ],
        )

        values, _stderr = self.complete_bash("hgc file sync --", 3)
        self.assertIn("--profile", values)
        self.assertIn("--dry-run", values)
        self.assertIn("--port", values)
        self.assertIn("--identity", values)
        self.assertIn("--exclude", values)
        self.assertIn("--skip-create", values)
        self.assertIn("--ignore-existing", values)
        self.assertNotIn("--force", values)
        self.assertNotIn("--git-changed", values)
        self.assertNotIn("--delete", values)
        self.assertNotIn("--update", values)

        values, _stderr = self.complete_bash("hgc config ", 2)
        for command in CommandGroup.command_names("config", "apply"):
            self.assertIn(command, values)
            profiles, stderr = self.complete_bash(f"hgc c {command} -P ", 4)
            self.assertEqual(profiles, ["content"])
            self.assertEqual(stderr, "")

        values, _stderr = self.complete_bash("hgc skill ", 2)
        for command in CommandGroup.command_names("skill", "add"):
            self.assertIn(command, values)
            skills, stderr = self.complete_bash(f"hgc skill {command} ", 3)
            self.assertIn("external-one", skills)
            self.assertEqual(stderr, "")

        values, _stderr = self.complete_bash("hgc file push --", 3)
        self.assertIn("--git-changed", values)
        self.assertIn("--delete", values)
        self.assertIn("--update", values)

        values, _stderr = self.complete_bash("hgc file push --", 3)
        self.assertIn("--git-changed", values)

        values, _stderr = self.complete_bash("hgc file pull --", 3)
        self.assertNotIn("--git-changed", values)
        self.assertIn("--delete", values)
        self.assertIn("--update", values)

        values, _stderr = self.complete_bash("hgc file init --", 3)
        self.assertIn("--root", values)
        self.assertIn("--force", values)
        self.assertIn("--dry-run", values)
        self.assertNotIn("--profile", values)

        values, _stderr = self.complete_bash("hgc file pack --", 3)
        for option in (
            "--root",
            "--profile",
            "--no-config",
            "--output",
            "--force",
            "--git-changed",
            "--exclude",
            "--dry-run",
        ):
            self.assertIn(option, values)
        self.assertNotIn("--delete", values)
        self.assertNotIn("--port", values)
        self.assertNotIn("--identity", values)

        values, _stderr = self.complete_bash("hgc file apply --", 3)
        for option in (
            "--root",
            "--delete",
            "--skip-create",
            "--ignore-existing",
            "--update",
            "--dry-run",
        ):
            self.assertIn(option, values)
        self.assertNotIn("--profile", values)
        self.assertNotIn("--exclude", values)
        self.assertNotIn("--git-changed", values)
        self.assertNotIn("--force", values)

        values, _stderr = self.complete_bash("hgc service model-proxy ", 3)
        self.assertEqual(values, ["start", "stop", "restart"])

        values, _stderr = self.complete_bash("hgc file ", 2)
        self.assertEqual(
            values,
            ["push", "pull", "sync", "init", "pack", "apply", "rule", "purge", "clean"],
        )

        values, _stderr = self.complete_bash("hgc file purge --", 3)
        self.assertIn("--dry-run", values)
        self.assertIn("--paths", values)

        values, _stderr = self.complete_bash("hgc source ", 2)
        self.assertEqual(
            values, ["list", "ls", "show", "add", "a", "remove", "rm", "sync"]
        )
        values, _stderr = self.complete_bash("hgc tool ", 2)
        self.assertEqual(
            set(values),
            {
                "list",
                "check",
                "ls",
                "add",
                "a",
                "remove",
                "rm",
                "install",
                "i",
                "upgrade",
                "update",
                "u",
                "uninstall",
            },
        )
        values, _stderr = self.complete_bash("hgc tool check --", 3)
        self.assertIn("--strict", values)

        values, _stderr = self.complete_bash("hgc source sync --", 3)
        self.assertIn("--profile", values)
        self.assertIn("--reanchor", values)
        self.assertIn("--checkout-dir", values)

    def test_space_purge_help_and_argument_constraints(self) -> None:
        stdout, stderr = self.run_cli("file", "purge", "--help")
        self.assertEqual(stderr, "")
        self.assertIn("PATH", stdout)
        self.assertIn("--dry-run", stdout)
        self.assertIn("--paths", stdout)

        _stdout, stderr = self.run_cli("file", "purge", ".", "--paths", expected=2)
        self.assertIn("--paths cannot be combined", stderr)

        _stdout, stderr = self.run_cli(
            "file", "purge", "--dry-run", "--paths", expected=2
        )
        self.assertIn("--paths cannot be combined", stderr)

    def test_cli_import_does_not_eagerly_load_questionary(self) -> None:
        environment = dict(os.environ)
        environment["PYTHONPATH"] = str(ROOT / "src")
        result = subprocess.run(
            [
                sys.executable,
                "-c",
                "import sys; import hagency_cli.cli; print('questionary' in sys.modules)",
            ],
            capture_output=True,
            check=True,
            env=environment,
            text=True,
        )

        self.assertEqual(result.stdout.strip(), "False")

    def test_space_purge_dispatches_normalized_paths_and_dry_run(self) -> None:
        report = mock.Mock(exit_code=0)
        ui = commands_purge_ui_module.QuestionaryCleanupUI()
        with (
            mock.patch.object(
                commands_purge_ui_module, "QuestionaryCleanupUI", return_value=ui
            ),
            mock.patch.object(
                commands_file_module, "purge_space", return_value=report
            ) as purge_mock,
            mock.patch.object(
                commands_file_module, "render_cleanup_report"
            ) as render_mock,
        ):
            self.run_cli("file", "purge", ".", "nested/..", "--dry-run")

        request = purge_mock.call_args.args[0]
        self.assertEqual(request.paths, (self.root.resolve(), self.root.resolve()))
        self.assertTrue(request.dry_run)
        self.assertEqual(purge_mock.call_args.kwargs, {"ui": ui})
        render_mock.assert_called_once_with(report, presented_plan=None)

    def test_space_purge_preserves_symlink_path_for_core_validation(self) -> None:
        scan_link = self.root / "scan-link"
        try:
            scan_link.symlink_to(self.root / "local-source", target_is_directory=True)
        except OSError as exc:
            self.skipTest(f"could not create symlink: {exc}")

        with (
            mock.patch.object(commands_purge_ui_module, "QuestionaryCleanupUI"),
            mock.patch.object(
                commands_file_module, "purge_space", return_value=mock.Mock(exit_code=0)
            ) as purge_mock,
            mock.patch.object(commands_file_module, "render_cleanup_report"),
        ):
            self.run_cli("file", "purge", "scan-link")

        request = purge_mock.call_args.args[0]
        self.assertEqual(request.paths, (scan_link.absolute(),))

    def test_space_purge_questionary_prompts_preserve_safe_defaults(self) -> None:
        choice = mock.Mock(label="project | target | 1 KiB", id="choice-id")
        choice.preselected = True
        choice.project_path = self.root / "project"
        checkbox_prompt = mock.Mock()
        checkbox_prompt.unsafe_ask.return_value = ["choice-id"]
        with mock.patch.object(
            commands_purge_ui_module.questionary,
            "checkbox",
            return_value=checkbox_prompt,
        ) as checkbox_mock:
            selected = commands_purge_ui_module.QuestionaryCleanupUI().select((choice,))

        self.assertEqual(selected, ("choice-id",))
        checkbox_choices = checkbox_mock.call_args.kwargs["choices"]
        self.assertIsInstance(
            checkbox_choices[0], commands_purge_ui_module.questionary.Separator
        )
        self.assertEqual(checkbox_choices[0].title, str(choice.project_path))
        checkbox_choice = checkbox_choices[1]
        self.assertEqual(checkbox_choice.title, choice.label)
        self.assertEqual(checkbox_choice.value, choice.id)
        self.assertTrue(checkbox_choice.checked)
        checkbox_prompt.unsafe_ask.assert_called_once_with()

        confirm_prompt = mock.Mock()
        confirm_prompt.unsafe_ask.return_value = True
        exact_path = self.root / "project" / "target"
        output = io.StringIO()
        with (
            mock.patch.object(
                commands_purge_ui_module.questionary,
                "confirm",
                return_value=confirm_prompt,
            ) as confirm_mock,
            contextlib.redirect_stdout(output),
        ):
            confirmed = commands_purge_ui_module.QuestionaryCleanupUI().confirm_exact(
                (exact_path,), 1024
            )

        self.assertTrue(confirmed)
        self.assertIn(str(exact_path), output.getvalue())
        self.assertEqual(confirm_mock.call_args.kwargs["default"], False)
        confirm_prompt.unsafe_ask.assert_called_once_with()

    def test_space_purge_rendering_shows_exact_plan_results_and_path_edits(
        self,
    ) -> None:
        selected_path = self.root / "old-project" / "node_modules"
        recent_path = self.root / "active-project" / "target"
        choices = (
            files_purge_models_module.CleanupCandidate(
                id="old",
                exact_path=selected_path,
                project_path=selected_path.parent,
                artifact_kind="node_modules",
                size_bytes=1024,
                activity=files_purge_models_module.Activity.OLD,
                preselected=True,
            ),
            files_purge_models_module.CleanupCandidate(
                id="recent",
                exact_path=recent_path,
                project_path=recent_path.parent,
                artifact_kind="target",
                size_bytes=None,
                activity=files_purge_models_module.Activity.RECENT,
                preselected=False,
            ),
        )
        preview = files_purge_models_module.CleanupReport(
            disposition=files_purge_models_module.CleanupDisposition.PREVIEW,
            roots=(self.root,),
            choices=choices,
            selected_paths=(selected_path,),
            results=(
                files_purge_models_module.CleanupItemResult(
                    exact_path=selected_path,
                    disposition=files_purge_models_module.ItemDisposition.WOULD_REMOVE,
                    size_bytes=1024,
                ),
            ),
            issues=(
                files_purge_models_module.CleanupIssue(
                    "scan_notice",
                    self.root,
                    "one directory was unreadable",
                    is_failure=False,
                ),
            ),
            known_bytes=1024,
        )
        stdout = io.StringIO()
        stderr = io.StringIO()
        with (
            contextlib.redirect_stdout(stdout),
            contextlib.redirect_stderr(stderr),
        ):
            commands_purge_render_module.render_cleanup_report(preview)

        rendered = stdout.getvalue()
        self.assertIn(
            f"[selected]  | old | directory | node_modules | 1.0 KiB | {selected_path}",
            rendered,
        )
        self.assertIn(
            f"[ ]  | recent | directory | target | size unknown | {recent_path}",
            rendered,
        )
        self.assertIn(f"Would remove: {selected_path}", rendered)
        self.assertIn("Preview complete: 1 artifact(s), known size 1.0 KiB.", rendered)
        self.assertIn("Warning [scan_notice]", stderr.getvalue())

        edit_report = files_purge_models_module.PathsEditReport(
            config_path=self.root / "space-purge-paths",
            before_roots=(self.root / "before",),
            after_roots=(self.root / "after",),
            editor="vi",
            issues=(),
        )
        stdout = io.StringIO()
        with contextlib.redirect_stdout(stdout):
            commands_purge_render_module.render_paths_edit_report(edit_report)
        rendered = stdout.getvalue()
        self.assertIn("Before:\n", rendered)
        self.assertIn(str(self.root / "before"), rendered)
        self.assertIn("After:\n", rendered)
        self.assertIn(str(self.root / "after"), rendered)

    def test_space_purge_paths_dispatch_and_exit_mapping(self) -> None:
        paths_report = mock.Mock(exit_code=0)
        with (
            mock.patch.object(
                commands_file_module, "edit_purge_paths", return_value=paths_report
            ) as edit_mock,
            mock.patch.object(
                commands_file_module, "render_paths_edit_report"
            ) as render_mock,
        ):
            self.run_cli("file", "purge", "--paths")
        edit_mock.assert_called_once_with()
        render_mock.assert_called_once_with(paths_report)

        failed_paths_report = mock.Mock(exit_code=5)
        with (
            mock.patch.object(
                commands_file_module,
                "edit_purge_paths",
                return_value=failed_paths_report,
            ),
            mock.patch.object(commands_file_module, "render_paths_edit_report"),
        ):
            self.run_cli("file", "purge", "--paths", expected=5)

        purge_report = mock.Mock(exit_code=7)
        with (
            mock.patch.object(commands_purge_ui_module, "QuestionaryCleanupUI"),
            mock.patch.object(
                commands_file_module, "purge_space", return_value=purge_report
            ),
            mock.patch.object(commands_file_module, "render_cleanup_report"),
        ):
            self.run_cli("file", "purge", expected=7)

        with (
            mock.patch.object(commands_purge_ui_module, "QuestionaryCleanupUI"),
            mock.patch.object(
                commands_file_module, "purge_space", side_effect=KeyboardInterrupt
            ),
        ):
            self.run_cli("file", "purge", expected=130)

    def test_bash_completion_includes_workspace_catalog_values(self) -> None:
        self.run_cli("tool", "add", "demo", "-P", "content")
        for verb, option in (("ls", "-P"), ("list", "--profile")):
            values, _stderr = self.complete_bash(
                f"hgc tool {verb} {option} content de", 5
            )
            self.assertEqual(values, ["demo"])

        values, _ = self.complete_bash("hgc skill list -S lo", 4)
        self.assertIn("local-source", values)
        values, _ = self.complete_bash("hgc skill list -P con", 4)
        self.assertIn("content", values)

        values, _stderr = self.complete_bash("hgc source show ", 3)
        self.assertEqual(values, ["local-source", "workbench"])

        values, _stderr = self.complete_bash("hgc config show -P ", 4)
        self.assertEqual(values, ["content"])

        values, _stderr = self.complete_bash("hgc skill add ", 3)
        self.assertIn("local-one", values)
        self.assertIn("external-one", values)
        self.assertIn("workbench:skills/local-one", values)
        self.assertIn("local-source:nested/external-one", values)
        values, _stderr = self.complete_bash("hgc config add ", 3)
        self.assertIn("external-one", values)

        self.write_skill(self.root / "skills" / "external-one")
        values, _stderr = self.complete_bash("hgc skill add ", 3)
        self.assertNotIn("external-one", values)
        self.assertIn("workbench:skills/external-one", values)
        values, _stderr = self.complete_bash("hgc config add ", 3)
        self.assertNotIn("external-one", values)
        self.assertIn("workbench:skills/external-one", values)
        self.assertIn("local-source:nested/external-one", values)

    def test_bash_completion_filters_selectors_and_used_values(self) -> None:
        values, _stderr = self.complete_bash("hgc source sync local-source ", 4)
        self.assertNotIn("local-source", values)

    def test_bash_completion_respects_root_checkout_and_directory_context(self) -> None:
        outside = self.root / "outside"
        outside.mkdir()
        words = f"hgc source show --root {shlex.quote(self.root.as_posix())} "
        values, _stderr = self.complete_bash(words, 5, cwd=outside)
        self.assertEqual(values, ["local-source", "workbench"])

        checkout_override = self.root / "other-checkouts"
        self.write_skill(
            checkout_override / "acme/ExamplePack" / "skills" / "remote-one"
        )
        self.append_remote_source()
        words = f"hgc skill add --root {shlex.quote(self.root.as_posix())} --checkout-dir {shlex.quote(checkout_override.as_posix())} "
        values, _stderr = self.complete_bash(words, 7, cwd=outside)
        self.assertIn("remote-one", values)
        self.assertIn("acme/ExamplePack:skills/remote-one", values)

        directory = outside / "consumer"
        directory.mkdir()
        values, _stderr = self.complete_bash("hgc config init --root con", 4, cwd=outside)
        self.assertEqual(values, ["consumer/"])

    def test_bash_directory_completion_lists_children_for_empty_value(self) -> None:
        values, stderr = self.complete_bash("hgc config init --root ", 4)

        self.assertEqual(stderr, "")
        self.assertEqual(values, [".agents/", "local-source/", "skills/"])

    def test_bash_completion_catalog_failures_are_silent(self) -> None:
        missing = self.root / "missing"
        missing.mkdir()
        words = f"hgc source show --root {missing} "
        values, stderr = self.complete_bash(words, 5)
        self.assertEqual(values, [])
        self.assertEqual(stderr, "")

        broken = self.root / "broken"
        broken.mkdir()
        (broken / ".agents/config/hagency").mkdir(parents=True)
        (broken / ".agents/config/hagency/config.toml").write_text("[source\n", encoding="utf-8")
        words = f"hgc source show --root {broken} "
        values, stderr = self.complete_bash(words, 5)
        self.assertEqual(values, [])
        self.assertEqual(stderr, "")

        malformed = self.root / "malformed"
        malformed.mkdir()
        (malformed / ".agents/config/hagency").mkdir(parents=True)
        (malformed / ".agents/config/hagency/config.toml").write_text(
            'source = "not-a-table"\n', encoding="utf-8"
        )
        words = f"hgc source show --root {malformed} "
        values, stderr = self.complete_bash(words, 5)
        self.assertEqual(values, [])
        self.assertEqual(stderr, "")

        self.append_remote_source()
        values, stderr = self.complete_bash("hgc skill add acme/ExamplePack:", 3)
        self.assertEqual(values, [])
        self.assertEqual(stderr, "")

    def test_completion_script_and_isolated_install_bind_only_hgc(self) -> None:
        stdout, stderr = self.run_main("--show-completion", "bash")
        self.assertEqual(stderr, "")
        self.assertIn("_HGC_COMPLETE=complete_bash", stdout)
        self.assertIn("complete -o default -F _hgc_completion hgc", stdout)
        self.assertNotIn(" hagency", stdout)

        home = self.root / "isolated-home"
        home.mkdir()
        with mock.patch.dict(os.environ, {"HOME": str(home), "USERPROFILE": str(home)}):
            stdout, stderr = self.run_main("--install-completion", "bash")
        self.assertEqual(stderr, "")
        self.assertIn("_hgc_completion", stdout)
        self.assertEqual(list(home.iterdir()), [])

    def test_show_completion_rejects_an_unknown_explicit_shell(self) -> None:
        stdout, stderr = self.run_main("--show-completion", "junk", expected=2)

        self.assertEqual(stdout, "")
        self.assertIn("Invalid value for '--show-completion'", stderr)
        self.assertIn("junk", stderr)

    def test_init_creates_config_and_refuses_existing_without_force(self) -> None:
        new_root = self.root / "new-workspace"
        stdout, _stderr = self.run_cli("config", "init", "--root", str(new_root), cwd=self.root)
        self.assertIn("initialized config:", stdout)
        self.assertTrue((new_root / ".agents/config/hagency/config.toml").exists())
        with (new_root / ".agents/config/hagency/config.toml").open("rb") as handle:
            self.assertEqual(tomllib.load(handle), {"include": []})

        _stdout, stderr = self.run_cli("config", "init", "--root", str(new_root), expected=1)
        self.assertIn("config already exists", stderr)

        stdout, _stderr = self.run_cli(
            "config", "init", "--root", str(new_root), "--force", "--dry-run"
        )
        self.assertIn("Would initialize", stdout)

    def test_workspace_discovery_and_root_override(self) -> None:
        nested = self.root / "a" / "b"
        nested.mkdir(parents=True)

        stdout, _stderr = self.run_cli("source", "list", cwd=nested)
        self.assertIn("local-source\tlocal", stdout)

        other = self.root / "other"
        other.mkdir()
        (other / ".agents/config/hagency").mkdir(parents=True)
        (other / ".agents/config/hagency/config.toml").write_text(
            textwrap.dedent(
                """
                [source.other-source]
                path = "other-source"
                """
            ).lstrip(),
            encoding="utf-8",
        )
        stdout, _stderr = self.run_cli(
            "source", "list", "--root", str(other), cwd=nested
        )
        self.assertIn("other-source\tlocal", stdout)
        self.assertNotIn("local-source\tlocal", stdout)

    def test_windows_git_bash_path_normalization(self) -> None:
        with mock.patch.object(paths_module.os, "name", "nt"):
            self.assertEqual(
                paths_module.normalize_windows_shell_path("/c/Users/me/project"),
                "C:/Users/me/project",
            )
            self.assertEqual(paths_module.normalize_windows_shell_path("/d"), "D:/")
            self.assertEqual(
                paths_module.normalize_windows_shell_path("/d/Projects/references"),
                "D:/Projects/references",
            )
            self.assertEqual(
                paths_module.normalize_windows_shell_path(r"C:\Users\me\project"),
                r"C:\Users\me\project",
            )

        with mock.patch.object(paths_module.os, "name", "posix"):
            self.assertEqual(
                paths_module.normalize_windows_shell_path("/c/Users/me/project"),
                "/c/Users/me/project",
            )

    def test_checkout_directory_selection_uses_platform_specific_default(self) -> None:
        defaults = {
            "checkout_dir": "~/Projects/references",
            "checkout_dir_windows": "/d/Projects/references",
        }

        self.assertEqual(
            workspace_sources_module.configured_checkout_dir(
                defaults, checkout_override=None, windows=True
            ),
            "/d/Projects/references",
        )
        self.assertEqual(
            workspace_sources_module.configured_checkout_dir(
                defaults, checkout_override=None, windows=False
            ),
            "~/Projects/references",
        )

    def test_checkout_directory_selection_falls_back_when_windows_default_is_missing_or_empty(
        self,
    ) -> None:
        cases = (
            {"checkout_dir": "~/Projects/references"},
            {"checkout_dir": "~/Projects/references", "checkout_dir_windows": ""},
        )

        for defaults in cases:
            with self.subTest(defaults=defaults):
                self.assertEqual(
                    workspace_sources_module.configured_checkout_dir(
                        defaults, checkout_override=None, windows=True
                    ),
                    "~/Projects/references",
                )

    def test_checkout_dir_cli_override_wins_over_configured_defaults(self) -> None:
        defaults = {
            "checkout_dir": "~/Projects/references",
            "checkout_dir_windows": "/d/Projects/references",
        }
        self.assertEqual(
            workspace_sources_module.configured_checkout_dir(
                defaults,
                checkout_override="cli-checkouts",
                windows=True,
            ),
            "cli-checkouts",
        )

        self.append_remote_source()
        self.config_path.write_text(
            self.config_path.read_text(encoding="utf-8").replace(
                'checkout_dir = "checkouts"',
                'checkout_dir = "checkouts"\ncheckout_dir_windows = "/d/Projects/references"',
            ),
            encoding="utf-8",
        )

        stdout, _stderr = self.run_cli(
            "source",
            "show",
            "acme/ExamplePack",
            "--checkout-dir",
            "cli-checkouts",
        )

        self.assertIn(
            f"resolved_path: {self.root / 'cli-checkouts' / 'acme/ExamplePack'}", stdout
        )

    def test_remote_source_without_checkout_directory_uses_platform_neutral_error(
        self,
    ) -> None:
        self.config_path.write_text(
            textwrap.dedent(
                """
                [source."acme/ExamplePack".remote]
                url = "https://example.invalid/acme/ExamplePack.git"
                """
            ).lstrip(),
            encoding="utf-8",
        )

        _stdout, stderr = self.run_cli("source", "show", "acme/ExamplePack", expected=1)

        self.assertIn("defaults.checkout_dir", stderr)
        self.assertIn("source add --checkout-dir", stderr)

    def test_dry_run_command_output_is_shell_neutral(self) -> None:
        stdout = io.StringIO()

        with contextlib.redirect_stdout(stdout):
            result = workspace_git_module.run(
                ["git", "status"], cwd=self.root, dry_run=True, progress=render_event
            )

        output = stdout.getvalue()
        self.assertIsNone(result)
        self.assertIn(f"+ cwd: {self.root}", output)
        self.assertIn("+ cmd: git status", output)
        self.assertNotIn("&&", output)

    def test_source_add_list_show_remove_use_generic_schema(self) -> None:
        stdout, _stderr = self.run_cli(
            "source",
            "add",
            "acme/ExamplePack",
            "--url",
            "https://example.invalid/acme/ExamplePack.git",
            "--ref",
            "main",
        )
        self.assertIn("added source: acme/ExamplePack", stdout)
        added = self.read_config()["source"]["acme/ExamplePack"]
        self.assertEqual(
            added["remote"]["url"], "https://example.invalid/acme/ExamplePack.git"
        )
        self.assertNotIn("skills_path", added)

        stdout, _stderr = self.run_cli("source", "list")
        self.assertIn("name\ttype\tpath\turl\tref", stdout)
        self.assertIn("acme/ExamplePack\tremote", stdout)
        stdout, _stderr = self.run_cli("source", "ls")
        self.assertIn("acme/ExamplePack\tremote", stdout)

        stdout, _stderr = self.run_cli("source", "show", "acme/ExamplePack")
        self.assertIn("name: acme/ExamplePack", stdout)
        self.assertIn("remote.ref: main", stdout)
        self.assertNotIn("skills_path", stdout)

        stdout, _stderr = self.run_cli("source", "rm", "acme/ExamplePack")
        self.assertIn("removed source: acme/ExamplePack", stdout)
        self.assertNotIn("acme/ExamplePack", self.read_config()["source"])

    def test_source_add_rewrite_preserves_windows_checkout_directory(self) -> None:
        self.config_path.write_text(
            self.config_path.read_text(encoding="utf-8").replace(
                'checkout_dir = "checkouts"',
                'checkout_dir = "checkouts"\ncheckout_dir_windows = "/d/Projects/references"',
            ),
            encoding="utf-8",
        )

        self.run_cli(
            "source",
            "add",
            "acme/ExamplePack",
            "--url",
            "https://example.invalid/acme/ExamplePack.git",
        )

        self.assertEqual(
            self.read_config()["defaults"]["checkout_dir_windows"],
            "/d/Projects/references",
        )

    def test_source_top_level_short_alias(self) -> None:
        stdout, _stderr = self.run_cli("s", "ls")

        self.assertIn("local-source\tlocal", stdout)

    def test_source_add_url_positional_infers_name(self) -> None:
        stdout, _stderr = self.run_cli(
            "source",
            "add",
            "https://example.invalid/acme/ExamplePack.git",
        )

        self.assertIn("added source: acme/ExamplePack", stdout)
        added = self.read_config()["source"]["acme/ExamplePack"]
        self.assertEqual(
            added["remote"]["url"], "https://example.invalid/acme/ExamplePack.git"
        )

    def test_source_add_url_positional_strips_trailing_slash_and_git_suffix(
        self,
    ) -> None:
        stdout, _stderr = self.run_cli(
            "source",
            "add",
            "https://example.invalid/acme/ExamplePack.git/",
        )

        self.assertIn("added source: acme/ExamplePack", stdout)
        self.assertIn("acme/ExamplePack", self.read_config()["source"])

    def test_source_add_scp_style_url_positional_infers_name(self) -> None:
        stdout, _stderr = self.run_cli(
            "source",
            "add",
            "git@example.invalid:acme/ExamplePack.git",
        )

        self.assertIn("added source: acme/ExamplePack", stdout)
        added = self.read_config()["source"]["acme/ExamplePack"]
        self.assertEqual(
            added["remote"]["url"], "git@example.invalid:acme/ExamplePack.git"
        )

    def test_source_add_url_accepts_an_explicit_id(self) -> None:
        url = "https://example.invalid/acme/ExamplePack.git"
        self.run_cli("source", "add", url, "--name", "example-pack-alt")
        self.assertEqual(self.read_config()["source"]["example-pack-alt"]["remote"]["url"], url)

    def test_source_add_sync_dry_run_prints_added_source_sync(self) -> None:
        self.config_path.write_text(
            self.config_path.read_text(encoding="utf-8").replace(
                'checkout_dir = "checkouts"',
                'checkout_dir = "checkouts"\ndepth = 1',
            ),
            encoding="utf-8",
        )

        stdout, _stderr = self.run_cli(
            "source",
            "add",
            "https://example.invalid/acme/ExamplePack.git",
            "--sync",
            "--dry-run",
        )

        self.assertIn("Would add source:", stdout)
        self.assertIn('[source."acme/ExamplePack".remote]', stdout)
        self.assertIn("sync source [1/1] acme/ExamplePack", stdout)
        self.assertIn(
            "git clone --origin origin --branch main --depth 1 https://example.invalid/acme/ExamplePack.git",
            stdout,
        )
        self.assertNotIn("acme/ExamplePack", self.read_config().get("source", {}))

    def test_source_add_sync_writes_config_and_syncs_added_source(self) -> None:
        self.config_path.write_text(
            self.config_path.read_text(encoding="utf-8").replace(
                'checkout_dir = "checkouts"',
                'checkout_dir = "checkouts"\ndepth = 1',
            ),
            encoding="utf-8",
        )

        with mock.patch.object(
            workspace_sources_module, "run_git_network"
        ) as sync_mock:
            stdout, _stderr = self.run_cli(
                "source",
                "add",
                "https://example.invalid/acme/ExamplePack.git",
                "--sync",
            )

        self.assertIn("added source: acme/ExamplePack", stdout)
        self.assertIn("sync source [1/1] acme/ExamplePack", stdout)
        self.assertIn("acme/ExamplePack", self.read_config()["source"])
        sync_mock.assert_called_once()
        clone = sync_mock.call_args.args[0]
        self.assertEqual(clone[:2], ["git", "clone"])
        self.assertEqual(clone[clone.index("--depth") + 1], "1")
        self.assertEqual(Path(clone[-1]), self.root / "checkouts/acme/ExamplePack")
        self.assertEqual(sync_mock.call_args.kwargs["dry_run"], False)

    def test_source_add_uses_owner_even_when_basename_is_available(self) -> None:
        stdout, _stderr = self.run_cli(
            "source", "add", "https://example.invalid/anthropic/skills.git"
        )

        self.assertIn("added source: anthropic/skills", stdout)
        self.assertIn("anthropic/skills", self.read_config()["source"])

    def test_source_add_same_repo_name_under_different_owners_has_separate_checkouts(
        self,
    ) -> None:
        self.run_cli("source", "add", "https://example.invalid/anthropic/skills.git")

        stdout, _stderr = self.run_cli(
            "source", "add", "https://example.invalid/mattpocock/skills.git"
        )

        self.assertIn("added source: mattpocock/skills", stdout)
        added = self.read_config()["source"]["mattpocock/skills"]
        self.assertEqual(
            added["remote"]["url"], "https://example.invalid/mattpocock/skills.git"
        )
        for source_id in ("anthropic/skills", "mattpocock/skills"):
            stdout, _ = self.run_cli("source", "show", source_id)
            self.assertIn(
                f"resolved_path: {self.root / 'checkouts' / source_id}", stdout
            )

    def test_source_add_rejects_wrong_checkout_path_and_foreign_repository(
        self,
    ) -> None:
        url = "https://github.com/acme/repo.git"
        before = self.config_path.read_bytes()
        _, stderr = self.run_cli("s", "a", url, "--path", "flat/repo", expected=1)
        self.assertIn("must end in acme/repo", stderr)
        checkout = self.root / "checkouts/acme/repo"
        self.run_git(None, "init", "-b", "main", str(checkout))
        self.run_git(
            checkout, "remote", "add", "origin", "https://other.invalid/acme/repo.git"
        )
        with mock.patch.dict(os.environ, {"GIT_ALLOW_PROTOCOL": "file"}):
            _, stderr = self.run_cli("s", "a", url, "--sync", expected=1)
        self.assertIn("will not be retargeted", stderr)
        self.assertEqual(self.config_path.read_bytes(), before)
        self.assertEqual(
            self.run_git(checkout, "remote", "get-url", "origin"),
            "https://other.invalid/acme/repo.git",
        )

    def test_source_edits_can_repair_one_invalid_entry_without_resolving_the_rest(
        self,
    ) -> None:
        with self.config_path.open("a", encoding="utf-8") as handle:
            handle.write(
                '\n[source.repo.remote]\nurl = "https://github.com/acme/repo"\n'
            )
        profile = self.root / ".agents/config/hagency/profiles/content/config.toml"
        profile.write_text('name = "content"\n[skill.repo]\n', encoding="utf-8")
        self.run_cli("s", "a", "new", "--path", "./new")
        self.run_cli("s", "rm", "local-source")
        before = self.config_path.read_bytes()
        _, stderr = self.run_cli("s", "rm", "repo", expected=1)
        self.assertIn("referenced by", stderr)
        self.run_cli("s", "rm", "repo", "--force", "--dry-run")
        self.assertEqual(self.config_path.read_bytes(), before)
        self.run_cli("s", "rm", "repo", "--force")
        self.assertEqual(self.read_config()["source"], {"new": {"path": "./new"}})

    def test_source_add_sync_failed_first_fetch_restores_registry(self) -> None:
        before = self.config_path.read_bytes()
        with (
            mock.patch.dict(os.environ, {"GIT_ALLOW_PROTOCOL": "file"}),
            mock.patch.object(workspace_sources_module.time, "sleep"),
        ):
            for ref in ("main", "refs/heads/main", "refs/tags/v1"):
                with self.subTest(ref=ref):
                    _, stderr = self.run_cli(
                        "s",
                        "a",
                        "acme/repo",
                        "--url",
                        (self.root / "absent").as_uri(),
                        "--ref",
                        ref,
                        "--sync",
                        expected=1,
                    )
                    self.assertIn("registration rolled back", stderr)
                    self.assertEqual(self.config_path.read_bytes(), before)
                    self.assertEqual(list((self.root / "checkouts/acme").glob("*")), [])

    def test_first_checkout_honors_qualified_branch_and_tag_of_the_same_name(
        self,
    ) -> None:
        origin = self.root / "origin"
        self.run_git(None, "init", "-b", "release", str(origin))
        tag = self.commit_file(origin, "tag", "tagged")
        self.run_git(origin, "tag", "release")
        branch = self.commit_file(origin, "branch", "advanced")
        for kind, expected in (("heads", branch), ("tags", tag)):
            with self.subTest(kind=kind):
                name = f"acme/{kind}"
                args = (
                    "s",
                    "a",
                    name,
                    "--url",
                    origin.as_uri(),
                    "--ref",
                    f"refs/{kind}/release",
                    "--sync",
                )
                self.run_cli(*args, "-n")
                checkout = self.root / "checkouts" / name
                self.assertFalse(checkout.exists())
                self.run_cli(*args)
                self.assertEqual(self.run_git(checkout, "rev-parse", "HEAD"), expected)
                self.assertEqual(
                    self.run_git(checkout, "branch", "--show-current"),
                    "release" if kind == "heads" else "",
                )

    def test_qualified_first_fetch_is_retained_if_checkout_of_fetched_tag_fails(
        self,
    ) -> None:
        origin = self.root / "origin"
        self.run_git(None, "init", "-b", "main", str(origin))
        expected = self.commit_file(origin, "content", "fixture")
        self.run_git(origin, "tag", "v1")
        run = workspace_sources_module.run

        def interrupt_checkout(command, **kwargs):
            if command[:2] == ["git", "checkout"]:
                raise OSError("checkout interrupted")
            return run(command, **kwargs)

        with mock.patch.object(
            workspace_sources_module, "run", side_effect=interrupt_checkout
        ):
            _, stderr = self.run_cli(
                "s",
                "a",
                "acme/repo",
                "--url",
                origin.as_uri(),
                "--ref",
                "refs/tags/v1",
                "--sync",
                expected=1,
            )
        self.assertIn("checkout interrupted", stderr)
        self.assertIn("retained", stderr)
        self.assertIn("acme/repo", self.read_config()["source"])
        checkout = self.root / "checkouts/acme/repo"
        self.assertEqual(self.run_git(checkout, "rev-parse", "refs/tags/v1"), expected)
        self.run_cli("s", "sync", "acme/repo")
        self.assertEqual(self.run_git(checkout, "rev-parse", "HEAD"), expected)

    def test_source_add_sync_validates_an_existing_checkout_once_and_sets_missing_remote(
        self,
    ) -> None:
        origin = self.root / "origin"
        checkout = self.root / "checkouts/acme/repo"
        self.run_git(None, "init", "-b", "main", str(origin))
        head = self.commit_file(origin, "upstream", "fixture")
        self.run_git(None, "init", "-b", "main", str(checkout))
        with mock.patch.object(
            workspace_sources_module,
            "checkout_has_remote",
            wraps=workspace_sources_module.checkout_has_remote,
        ) as check:
            self.run_cli("s", "a", "acme/repo", "--url", origin.as_uri(), "--sync")
        check.assert_called_once()
        self.assertEqual(self.run_git(checkout, "rev-parse", "HEAD"), head)
        self.assertEqual(
            self.run_git(checkout, "remote", "get-url", "origin"), origin.as_uri()
        )
        self.assertIn("acme/repo", self.read_config()["source"])

    def test_source_add_sync_refuses_multiple_fetch_urls_even_when_last_matches(
        self,
    ) -> None:
        checkout = self.root / "checkouts/acme/repo"
        expected = "https://github.com/acme/repo"
        self.run_git(None, "init", "-b", "main", str(checkout))
        self.run_git(
            checkout, "remote", "add", "origin", "https://other.invalid/acme/repo"
        )
        self.run_git(checkout, "remote", "set-url", "--add", "origin", expected)
        before = self.config_path.read_bytes()
        with mock.patch.dict(os.environ, {"GIT_ALLOW_PROTOCOL": "file"}):
            _, stderr = self.run_cli("s", "a", expected, "--sync", expected=1)
        self.assertIn("multiple URLs", stderr)
        self.assertIn("remote.origin.url", stderr)
        self.assertEqual(self.config_path.read_bytes(), before)

    def test_source_add_sync_retains_diverged_checkout_and_reports_reanchor_hint(
        self,
    ) -> None:
        origin, checkout = self.create_remote_source_pair("acme/repo", shallow=False)
        local = self.commit_file(checkout, "local", "local commit")
        self.commit_file(origin, "upstream", "upstream commit")
        _, stderr = self.run_cli(
            "s", "a", "acme/repo", "--url", origin.as_uri(), "--sync", expected=1
        )
        self.assertIn("cannot fast-forward", stderr)
        self.assertIn("hgc source sync acme/repo --reanchor", stderr)
        self.assertEqual(self.run_git(checkout, "rev-parse", "HEAD"), local)
        self.assertIn("acme/repo", self.read_config()["source"])

    def test_resolve_sources_reuses_shared_checkout_base(self) -> None:
        names = [f"acme/repo{i}" for i in range(16)]
        registry = {
            "defaults": {"checkout_dir": "checkouts"},
            "source": {
                n: {"remote": {"url": f"https://github.com/{n}"}} for n in names
            },
        }
        with mock.patch.object(
            Path, "resolve", autospec=True, side_effect=Path.resolve
        ) as resolve:
            sources = workspace_sources_module.resolve_sources(
                registry, repo_root=self.root, checkout_override=None
            )
        self.assertEqual(
            [s.path for s in sources.values()],
            [self.root / "checkouts" / n for n in names],
        )
        self.assertLessEqual(resolve.call_count, len(names) + 1)

    def test_source_checkout_owner_directory_cannot_redirect_into_another_owner(
        self,
    ) -> None:
        base = self.root / "checkouts"
        (base / "other").mkdir(parents=True)
        directory_link(base / "acme", base / "other")
        before = self.config_path.read_bytes()

        _, stderr = self.run_cli(
            "source", "add", "https://github.com/acme/repo", "--sync", "--dry-run", expected=1
        )

        self.assertIn("redirects to a different location", stderr)
        self.assertEqual(self.config_path.read_bytes(), before)
        self.assertFalse((base / "other/repo").exists())

    @unittest.skipUnless(os.name == "nt", "Windows checkout path collision")
    def test_case_variant_repo_ids_cannot_claim_the_same_windows_checkout(self) -> None:
        self.run_cli("source", "add", "https://example.invalid/Acme/Repo")
        before = self.config_path.read_bytes()
        _, stderr = self.run_cli(
            "source", "add", "https://other.invalid/acme/repo", expected=1
        )
        self.assertIn("use the same checkout", stderr)
        self.assertEqual(self.config_path.read_bytes(), before)

    @unittest.skipUnless(os.name == "nt", "Windows checkout path comparison")
    def test_source_add_accepts_windows_case_variant_of_canonical_path(self) -> None:
        self.run_cli(
            "s", "a", "https://github.com/acme/repo", "--path", "checkouts/Acme/Repo"
        )
        stdout, _ = self.run_cli("s", "show", "acme/repo")
        self.assertIn(f"resolved_path: {self.root / 'checkouts/Acme/Repo'}", stdout)

    def test_source_add_scp_address_uses_its_owner_namespace(
        self,
    ) -> None:
        self.run_cli("source", "add", "https://example.invalid/anthropic/skills.git")

        stdout, _stderr = self.run_cli(
            "source", "add", "git@example.invalid:mattpocock/skills.git"
        )

        self.assertIn("added source: mattpocock/skills", stdout)
        added = self.read_config()["source"]["mattpocock/skills"]
        self.assertEqual(
            added["remote"]["url"], "git@example.invalid:mattpocock/skills.git"
        )

    def test_source_add_duplicate_repository_id_fails(
        self,
    ) -> None:
        self.run_cli("source", "add", "https://example.invalid/anthropic/skills.git")
        self.run_cli("source", "add", "https://example.invalid/mattpocock/skills.git")

        _stdout, stderr = self.run_cli(
            "source", "add", "https://example.invalid/mattpocock/skills", expected=1
        )

        self.assertIn("source already exists: mattpocock/skills", stderr)

    def test_source_add_explicit_id_cannot_overwrite_an_existing_id(self) -> None:
        self.run_cli("source", "add", "https://example.invalid/anthropic/skills.git", "--name", "skills")
        original = self.config_path.read_bytes()
        _, error = self.run_cli("source", "add", "https://other.invalid/anthropic/skills.git", "--name", "skills", expected=1)
        self.assertIn("source already exists: skills", error)
        self.assertEqual(self.config_path.read_bytes(), original)

    def test_source_add_ownerless_url_requires_qualified_name(
        self,
    ) -> None:
        _stdout, stderr = self.run_cli(
            "source", "add", "https://example.invalid/skills", expected=1
        )

        self.assertIn("specify --name ID", stderr)
        self.run_cli(
            "source",
            "add",
            "https://example.invalid/skills.git",
            "--name",
            "team/skills",
        )
        self.assertIn("team/skills", self.read_config()["source"])

    def test_source_add_inferred_names_remain_case_sensitive(self) -> None:
        self.run_cli("source", "add", "https://example.invalid/acme/ExamplePack.git")

        stdout, _stderr = self.run_cli(
            "source", "add", "https://example.invalid/acme/example-pack"
        )
        self.assertIn("added source: acme/example-pack", stdout)

    def test_source_sync_default_depth_config_applies_to_clone_dry_run(self) -> None:
        self.append_remote_source()
        self.config_path.write_text(
            self.config_path.read_text(encoding="utf-8").replace(
                'checkout_dir = "checkouts"',
                'checkout_dir = "checkouts"\ndepth = 1',
            ),
            encoding="utf-8",
        )

        stdout, _stderr = self.run_cli(
            "source", "sync", "acme/ExamplePack", "--dry-run"
        )

        self.assertIn("sync source [1/1] acme/ExamplePack", stdout)
        self.assertNotIn("&&", stdout)
        self.assertIn(
            "git clone --origin origin --branch main --depth 1 https://example.invalid/acme/ExamplePack.git",
            stdout,
        )

    def test_source_sync_depth_flag_overrides_default_depth_config(self) -> None:
        self.append_remote_source()
        self.config_path.write_text(
            self.config_path.read_text(encoding="utf-8").replace(
                'checkout_dir = "checkouts"',
                'checkout_dir = "checkouts"\ndepth = 1',
            ),
            encoding="utf-8",
        )

        stdout, _stderr = self.run_cli(
            "source", "sync", "acme/ExamplePack", "--depth", "2", "--dry-run"
        )

        self.assertIn("sync source [1/1] acme/ExamplePack", stdout)
        self.assertIn(
            "git clone --origin origin --branch main --depth 2 https://example.invalid/acme/ExamplePack.git",
            stdout,
        )

    def test_source_sync_depth_rejects_non_positive_values(self) -> None:
        _stdout, stderr = self.run_cli(
            "source", "sync", "--depth", "0", "--dry-run", expected=2
        )
        self.assertIn("Invalid value for '--depth'", stderr)
        self.assertIn("x>=1", stderr)

    def test_source_sync_default_depth_config_rejects_non_positive_values(self) -> None:
        self.config_path.write_text(
            self.config_path.read_text(encoding="utf-8").replace(
                'checkout_dir = "checkouts"',
                'checkout_dir = "checkouts"\ndepth = 0',
            ),
            encoding="utf-8",
        )

        _stdout, stderr = self.run_cli("source", "sync", "--dry-run", expected=1)

        self.assertIn("defaults.depth must be a positive integer", stderr)

    def test_source_sync_existing_shallow_checkout_fast_forwards_after_remote_advances(
        self,
    ) -> None:
        origin, checkout = self.create_remote_source_checkout()
        latest = self.commit_file(origin, "two", "two")

        stdout, _stderr = self.run_cli("source", "sync", "acme/ExamplePack")

        self.assertIn("sync source [1/1] acme/ExamplePack", stdout)
        self.assertEqual(self.run_git(checkout, "rev-parse", "HEAD"), latest)
        self.assertNotIn("reset", stdout)

    def test_source_sync_recovers_depth_one_remote_tracking_divergence(self) -> None:
        origin, checkout = self.create_remote_source_checkout()
        latest = self.commit_file(origin, "two", "two")
        self.run_git(checkout, "fetch", "--depth", "1", "origin")

        self.assertIn(
            "[ahead 1, behind 1]",
            self.run_git(checkout, "status", "--short", "--branch"),
        )

        stdout, _stderr = self.run_cli("source", "sync", "acme/ExamplePack")

        self.assertIn("sync source [1/1] acme/ExamplePack", stdout)
        self.assertEqual(self.run_git(checkout, "rev-parse", "HEAD"), latest)
        self.assertNotIn("reset", stdout)

    def test_source_sync_reports_shared_shallow_lock_once_and_continues(self) -> None:
        origin, checkout = self.create_remote_source_checkout()
        latest = self.commit_file(origin, "two", "two")
        shared = checkout.rename(self.root / "shared clone")
        self.run_git(shared, "switch", "--detach")
        self.run_git(shared, "worktree", "add", str(checkout), "main")
        self.append_local_source("next")
        lock = shared / ".git" / "shallow.lock"
        contents = (shared / ".git" / "shallow").read_bytes()
        lock.write_bytes(contents)

        stdout, stderr = self.run_cli("s", "sync", "acme/ExamplePack", "next", expected=1)

        self.assertEqual(stdout.count("+ cmd: git fetch"), 1)
        self.assertNotIn("retry", stdout)
        self.assertIn("sync source [2/2] next", stdout)
        self.assertIn(str(lock), stderr)
        self.assertIn("rename", stderr)
        self.assertEqual(lock.read_bytes(), contents)
        lock.rename(lock.with_suffix(".lock.stale"))
        self.run_cli("s", "sync", "acme/ExamplePack")
        self.assertEqual(self.run_git(checkout, "rev-parse", "HEAD"), latest)

    @contextlib.contextmanager
    def paused_pack(self, checkout: Path):
        """Hold a real file:// transfer open after upload-pack has produced the pack."""
        config = self.root / "test.gitconfig"
        hook = self.root / "hold_pack.py"
        with socket.socket() as listener:
            listener.bind(("127.0.0.1", 0))
            listener.listen()
            listener.settimeout(10)
            hook.write_text(
                "import socket, subprocess, sys\n"
                "subprocess.run(sys.argv[1:], check=True)\n"
                f"with socket.create_connection({listener.getsockname()!r}, timeout=30) as s:\n"
                "    s.sendall(b'R')\n"
                "    s.recv(1)\n",
                encoding="utf-8",
            )
            command = shlex.join([Path(sys.executable).as_posix(), hook.as_posix()])
            self.run_git(
                None, "config", "--file", str(config), "uploadpack.packObjectsHook", command
            )

            @contextlib.contextmanager
            def wait_for_pack():
                with listener.accept()[0] as connection:
                    connection.settimeout(10)
                    self.assertEqual(connection.recv(1), b"R")
                    lock = checkout / ".git" / "shallow.lock"
                    deadline = time.monotonic() + 5
                    while not lock.exists() and time.monotonic() < deadline:
                        time.sleep(0.01)
                    self.assertTrue(lock.exists(), "fetch did not acquire its lock")
                    yield connection

            yield {"GIT_CONFIG_GLOBAL": str(config)}, wait_for_pack

    def test_source_sync_leaves_another_running_fetch_and_its_lock_alone(self) -> None:
        origin, checkout = self.create_remote_source_checkout()
        latest = self.commit_file(origin, "two", "two")
        lock = checkout / ".git" / "shallow.lock"
        with self.paused_pack(checkout) as (env, wait_for_pack):
            with subprocess.Popen(
                ["git", "fetch", "--depth", "1", "origin"], cwd=checkout,
                stdout=subprocess.PIPE, stderr=subprocess.PIPE, env={**os.environ, **env},
            ) as owner:
                with wait_for_pack() as connection:
                    contents = lock.read_bytes()
                    stdout, stderr = self.run_cli("s", "sync", "acme/ExamplePack", expected=1)
                    self.assertEqual(stdout.count("+ cmd: git fetch"), 1)
                    self.assertIn(str(lock), stderr)
                    self.assertEqual(lock.read_bytes(), contents)
                    self.assertIsNone(owner.poll())
                    connection.sendall(b"F")
                _, errors = owner.communicate(timeout=10)
                self.assertEqual(owner.returncode, 0, errors)
        self.assertFalse(lock.exists())
        self.run_cli("s", "sync", "acme/ExamplePack")
        self.assertEqual(self.run_git(checkout, "rev-parse", "HEAD"), latest)

    def test_source_sync_interrupts_a_fetch_while_git_holds_the_shallow_lock(self) -> None:
        origin, checkout = self.create_remote_source_checkout()
        latest = self.commit_file(origin, "two", "two")
        self.append_local_source("next")
        with self.paused_pack(checkout) as (env, wait_for_pack):
            for interrupt in ("timeout", "Ctrl+C"):
                with self.subTest(interrupt=interrupt), contextlib.ExitStack() as stack:
                    connection = None

                    def interrupt_when_locked(child, timeout):
                        nonlocal connection
                        connection = stack.enter_context(wait_for_pack())
                        if interrupt == "Ctrl+C":
                            raise KeyboardInterrupt
                        return child.communicate(timeout=0)

                    with (
                        mock.patch.dict(os.environ, env),
                        mock.patch("hagency_cli.workspace.git_transfer._communicate", interrupt_when_locked),
                    ):
                        stdout, stderr = self.run_cli(
                            "s", "sync", "acme/ExamplePack", "next",
                            expected=130 if interrupt == "Ctrl+C" else 1,
                        )
                    self.assertIsNotNone(connection)
                    with contextlib.suppress(ConnectionResetError):
                        self.assertEqual(connection.recv(1), b"", "pack helper survived cancellation")
                    self.assertFalse((checkout / ".git" / "shallow.lock").exists(), stderr)
                    self.assertEqual("sync source [2/2] next" in stdout, interrupt == "timeout")
                    self.assertEqual("timed out" in stderr, interrupt == "timeout")

        self.run_cli("s", "sync", "acme/ExamplePack")
        self.assertEqual(self.run_git(checkout, "rev-parse", "HEAD"), latest)

    def test_source_sync_real_divergence_fails_without_resetting_local_commit(
        self,
    ) -> None:
        origin, checkout = self.create_remote_source_checkout(shallow=False)
        local = self.commit_file(checkout, "local", "local")
        self.commit_file(origin, "remote", "remote")

        stdout, stderr = self.run_cli("source", "sync", "acme/ExamplePack", expected=1)

        self.assertIn("sync source [1/1] acme/ExamplePack", stdout)
        self.assertIn("cannot fast-forward", stderr)
        self.assertIn(
            "Tip: if these checkouts are disposable and local-only commits may be discarded, run:\n"
            "  hgc source sync acme/ExamplePack --reanchor",
            stderr,
        )
        self.assertEqual(self.run_git(checkout, "rev-parse", "HEAD"), local)
        self.assertNotIn("reset", stdout)

    def test_source_sync_reanchor_replaces_clean_divergent_branch_without_persistent_state(
        self,
    ) -> None:
        origin, checkout = self.create_remote_source_checkout(shallow=False)
        local = self.commit_file(checkout, "local", "local")
        remote = self.commit_file(origin, "remote", "remote")

        stdout, _stderr = self.run_cli(
            "source", "sync", "acme/ExamplePack", "--reanchor"
        )

        self.assertEqual(self.run_git(checkout, "rev-parse", "HEAD"), remote)
        self.assertEqual(self.run_git(checkout, "status", "--porcelain"), "")
        self.assertIn(
            f"reanchor source acme/ExamplePack: main {local} -> origin/main {remote}",
            stdout,
        )
        self.assertEqual(
            self.run_git(
                checkout, "for-each-ref", "--format=%(refname)", "refs/hagency"
            ),
            "",
        )
        self.assertFalse((checkout / ".git" / "hagency").exists())

    def test_source_sync_reanchor_rejects_staged_unstaged_and_untracked_changes(
        self,
    ) -> None:
        for dirty_kind in ("staged", "unstaged", "untracked"):
            with self.subTest(dirty_kind=dirty_kind):
                name = f"acme/{dirty_kind}-source"
                origin, checkout = self.create_remote_source_pair(name, shallow=False)
                local = self.commit_file(checkout, "local", "local")
                self.commit_file(origin, "remote", "remote")
                self.write_remote_source_config(name, origin, depth=None)

                if dirty_kind == "staged":
                    (checkout / "file.txt").write_text("staged", encoding="utf-8")
                    self.run_git(checkout, "add", "file.txt")
                elif dirty_kind == "unstaged":
                    (checkout / "file.txt").write_text("unstaged", encoding="utf-8")
                else:
                    (checkout / "untracked.txt").write_text(
                        "untracked", encoding="utf-8"
                    )

                _stdout, stderr = self.run_cli(
                    "source", "sync", name, "--reanchor", expected=1
                )

                self.assertIn(
                    "cannot reanchor main: checkout has staged, tracked, or untracked changes",
                    stderr,
                )
                self.assertNotIn("Tip:", stderr)
                self.assertEqual(self.run_git(checkout, "rev-parse", "HEAD"), local)
                self.assertNotEqual(self.run_git(checkout, "status", "--porcelain"), "")

    def test_source_sync_reanchor_refuses_to_overwrite_ignored_file(self) -> None:
        origin, checkout = self.create_remote_source_checkout(shallow=False)
        local = self.commit_file(checkout, "local", "local")
        (origin / "generated.txt").write_text("remote", encoding="utf-8")
        self.run_git(origin, "add", "generated.txt")
        self.run_git(
            origin,
            "-c",
            "user.name=Test User",
            "-c",
            "user.email=test@example.invalid",
            "commit",
            "-m",
            "remote",
        )
        (checkout / ".git" / "info" / "exclude").write_text(
            "generated.txt\n", encoding="utf-8"
        )
        (checkout / "generated.txt").write_text("keep", encoding="utf-8")
        self.assertEqual(self.run_git(checkout, "status", "--porcelain"), "")

        _stdout, stderr = self.run_cli(
            "source", "sync", "acme/ExamplePack", "--reanchor", expected=1
        )

        self.assertIn("git checkout --no-overwrite-ignore -B main origin/main", stderr)
        self.assertNotIn("Tip:", stderr)
        self.assertEqual(self.run_git(checkout, "rev-parse", "HEAD"), local)
        self.assertEqual(
            (checkout / "generated.txt").read_text(encoding="utf-8"), "keep"
        )

    def test_source_sync_reanchor_handles_unrelated_upstream_history(self) -> None:
        origin, checkout = self.create_remote_source_checkout(shallow=False)
        old_head = self.run_git(checkout, "rev-parse", "HEAD")
        self.run_git(origin, "checkout", "--orphan", "rewritten")
        self.run_git(origin, "rm", "-rf", ".")
        rewritten = self.commit_file(origin, "rewritten", "rewritten")
        self.run_git(origin, "branch", "-M", "main")

        stdout, _stderr = self.run_cli(
            "source", "sync", "acme/ExamplePack", "--reanchor"
        )

        self.assertEqual(self.run_git(checkout, "rev-parse", "HEAD"), rewritten)
        self.assertIn(
            f"reanchor source acme/ExamplePack: main {old_head} -> origin/main {rewritten}",
            stdout,
        )

    def test_source_sync_reanchor_batch_updates_eligible_sources_and_reports_dirty_source(
        self,
    ) -> None:
        fast_origin, fast_checkout = self.create_remote_source_pair(
            "acme/fast-source", shallow=False
        )
        fast_remote = self.commit_file(fast_origin, "fast remote", "fast remote")

        rewrite_origin, rewrite_checkout = self.create_remote_source_pair(
            "acme/rewrite-source", shallow=False
        )
        self.commit_file(rewrite_checkout, "rewrite local", "rewrite local")
        rewrite_remote = self.commit_file(
            rewrite_origin, "rewrite remote", "rewrite remote"
        )

        dirty_origin, dirty_checkout = self.create_remote_source_pair(
            "acme/dirty-source", shallow=False
        )
        dirty_local = self.commit_file(dirty_checkout, "dirty local", "dirty local")
        self.commit_file(dirty_origin, "dirty remote", "dirty remote")
        (dirty_checkout / "untracked.txt").write_text("keep", encoding="utf-8")

        self.write_remote_sources_config(
            {
                "acme/fast-source": fast_origin,
                "acme/rewrite-source": rewrite_origin,
                "acme/dirty-source": dirty_origin,
            },
            depth=None,
        )

        stdout, stderr = self.run_cli("source", "sync", "--reanchor", expected=1)

        self.assertEqual(self.run_git(fast_checkout, "rev-parse", "HEAD"), fast_remote)
        self.assertEqual(
            self.run_git(rewrite_checkout, "rev-parse", "HEAD"), rewrite_remote
        )
        self.assertEqual(self.run_git(dirty_checkout, "rev-parse", "HEAD"), dirty_local)
        self.assertIn("reanchor source acme/rewrite-source:", stdout)
        self.assertIn("source acme/dirty-source failed: cannot reanchor main", stderr)
        self.assertIn("source sync failed for: acme/dirty-source", stderr)
        self.assertNotIn("Tip:", stderr)

    def test_source_sync_aggregates_reanchor_tip_for_all_divergent_sources(
        self,
    ) -> None:
        first_origin, first_checkout = self.create_remote_source_pair(
            "acme/first-source", shallow=False
        )
        first_local = self.commit_file(first_checkout, "first local", "first local")
        self.commit_file(first_origin, "first remote", "first remote")

        second_origin, second_checkout = self.create_remote_source_pair(
            "acme/second-source", shallow=False
        )
        second_local = self.commit_file(second_checkout, "second local", "second local")
        self.commit_file(second_origin, "second remote", "second remote")

        self.write_remote_sources_config(
            {
                "acme/first-source": first_origin,
                "acme/second-source": second_origin,
            },
            depth=None,
        )

        _stdout, stderr = self.run_cli("source", "sync", expected=1)

        self.assertEqual(stderr.count("Tip:"), 1)
        self.assertIn(
            "  hgc source sync acme/first-source acme/second-source --reanchor",
            stderr,
        )
        self.assertIn(
            "source sync failed for: acme/first-source, acme/second-source", stderr
        )
        self.assertEqual(self.run_git(first_checkout, "rev-parse", "HEAD"), first_local)
        self.assertEqual(
            self.run_git(second_checkout, "rev-parse", "HEAD"), second_local
        )

    def test_source_sync_reanchor_dry_run_only_describes_conditional_behavior(
        self,
    ) -> None:
        origin, checkout = self.create_remote_source_checkout(shallow=False)
        old_head = self.commit_file(checkout, "local", "local")
        self.commit_file(origin, "remote", "remote")
        old_remote = self.run_git(checkout, "rev-parse", "origin/main")

        stdout, _stderr = self.run_cli(
            "source", "sync", "acme/ExamplePack", "--reanchor", "--dry-run"
        )

        self.assertIn(
            "git fetch origin +refs/heads/main:refs/remotes/origin/main", stdout
        )
        self.assertIn(
            "Would reanchor source acme/ExamplePack to origin/main "
            "only if the fetched history cannot fast-forward and the checkout is clean",
            stdout,
        )
        self.assertEqual(self.run_git(checkout, "rev-parse", "HEAD"), old_head)
        self.assertEqual(self.run_git(checkout, "rev-parse", "origin/main"), old_remote)

    def test_source_sync_reanchor_supports_profile_and_slice_selection(self) -> None:
        origins: dict[str, Path] = {}
        for name in ("acme/first-source", "acme/second-source", "acme/third-source"):
            origin, _checkout = self.create_remote_source_pair(name, shallow=False)
            origins[name] = origin
        self.write_remote_sources_config(origins, depth=None)
        (self.root / ".agents/config/hagency/profiles" / "content" / "config.toml").write_text(
            textwrap.dedent(
                """
                name = "content"

                [skill."acme/first-source"]

                [skill."acme/second-source"]

                [skill."acme/third-source"]
                """
            ).lstrip(),
            encoding="utf-8",
        )

        stdout, _stderr = self.run_cli(
            "source",
            "sync",
            "--profile",
            "content",
            "-s",
            "2:",
            "--reanchor",
            "--dry-run",
        )

        self.assertNotIn("sync source [1/3] acme/first-source", stdout)
        self.assertIn("sync source [2/3] acme/second-source", stdout)
        self.assertIn("Would reanchor source acme/second-source to origin/main", stdout)
        self.assertIn("sync source [3/3] acme/third-source", stdout)
        self.assertIn("Would reanchor source acme/third-source to origin/main", stdout)

    def test_source_sync_reanchor_keeps_fast_forward_and_clone_paths(self) -> None:
        origin, checkout = self.create_remote_source_checkout(shallow=False)
        latest = self.commit_file(origin, "remote", "remote")

        stdout, _stderr = self.run_cli(
            "source", "sync", "acme/ExamplePack", "--reanchor"
        )

        self.assertEqual(self.run_git(checkout, "rev-parse", "HEAD"), latest)
        self.assertNotIn("reanchor source", stdout)

        clone_checkout = self.root / "checkouts" / "acme/clone-source"
        self.write_remote_source_config("acme/clone-source", origin, depth=None)

        stdout, _stderr = self.run_cli(
            "source", "sync", "acme/clone-source", "--reanchor"
        )

        self.assertEqual(self.run_git(clone_checkout, "rev-parse", "HEAD"), latest)
        self.assertNotIn("reanchor source", stdout)

    def test_source_slice_parsing_valid_values(self) -> None:
        self.assertEqual(
            workspace_operations_sources_module.parse_source_slice("4:", 5), [4, 5]
        )
        self.assertEqual(
            workspace_operations_sources_module.parse_source_slice("2:4", 5), [2, 3, 4]
        )
        self.assertEqual(
            workspace_operations_sources_module.parse_source_slice(":3", 5), [1, 2, 3]
        )
        self.assertEqual(
            workspace_operations_sources_module.parse_source_slice("4", 5), [4]
        )
        self.assertEqual(
            workspace_operations_sources_module.parse_source_slice("1,3", 5), [1, 3]
        )
        self.assertEqual(
            workspace_operations_sources_module.parse_source_slice("1,3:", 5),
            [1, 3, 4, 5],
        )

    def test_source_slice_parsing_invalid_values(self) -> None:
        for value in ["0", "-1", "4:2", "abc", "1:2:3", "6", "1,,3", ",1", "1,"]:
            with (
                self.subTest(value=value),
                contextlib.redirect_stderr(io.StringIO()),
                self.assertRaises(WorkspaceError),
            ):
                workspace_operations_sources_module.parse_source_slice(value, 5)

    def test_source_sync_slice_dry_run_uses_original_indexes(self) -> None:
        self.append_local_source("second-source")
        self.append_local_source("third-source")

        stdout, _stderr = self.run_cli("source", "sync", "--dry-run", "-s", "3:4")

        self.assertNotIn("sync source [2/4] local-source", stdout)
        self.assertIn("sync source [3/4] second-source", stdout)
        self.assertIn("sync source [4/4] third-source", stdout)

    def test_source_sync_slice_accepts_jumping_indexes(self) -> None:
        self.append_local_source("second-source")
        self.append_local_source("third-source")

        stdout, _stderr = self.run_cli("source", "sync", "--dry-run", "-s", "1,3")

        self.assertIn("sync source [1/4] workbench", stdout)
        self.assertNotIn("sync source [2/4] local-source", stdout)
        self.assertIn("sync source [3/4] second-source", stdout)

    def test_source_sync_slice_accepts_jumping_index_plus_tail(self) -> None:
        self.append_local_source("second-source")
        self.append_local_source("third-source")

        stdout, _stderr = self.run_cli("source", "sync", "--dry-run", "-s", "1,3:")

        self.assertIn("sync source [1/4] workbench", stdout)
        self.assertNotIn("sync source [2/4] local-source", stdout)
        self.assertIn("sync source [3/4] second-source", stdout)
        self.assertIn("sync source [4/4] third-source", stdout)

    def test_source_sync_profile_slice_applies_after_profile_selection(self) -> None:
        self.append_local_source("second-source")
        self.append_local_source("third-source")
        (self.root / ".agents/config/hagency/profiles" / "content" / "config.toml").write_text(
            textwrap.dedent(
                """
                name = "content"

                [skill.local-source]

                [skill.second-source]

                [skill.third-source]
                """
            ).lstrip(),
            encoding="utf-8",
        )

        stdout, _stderr = self.run_cli(
            "source", "sync", "--profile", "content", "-s", "2:", "--dry-run"
        )

        self.assertNotIn("sync source [1/3] local-source", stdout)
        self.assertIn("sync source [2/3] second-source", stdout)
        self.assertIn("sync source [3/3] third-source", stdout)

    def test_source_sync_failure_continues_and_summarizes_without_traceback(
        self,
    ) -> None:
        self.append_local_source("second-source")
        self.append_local_source("third-source")

        def fake_sync(
            source,
            *,
            dry_run: bool,
            depth: int | None = None,
            reanchor: bool = False,
            progress=None,
        ) -> None:
            if source.name == "second-source":
                raise subprocess.CalledProcessError(128, ["git", "fetch", "origin"])

        with mock.patch.object(
            workspace_operations_sources_module, "sync_source", side_effect=fake_sync
        ):
            stdout, stderr = self.run_cli("source", "sync", expected=1)

        self.assertIn("sync source [2/4] local-source", stdout)
        self.assertIn("sync source [3/4] second-source", stdout)
        self.assertIn("sync source [4/4] third-source", stdout)
        self.assertIn("source second-source failed", stderr)
        self.assertIn("source sync failed for: second-source", stderr)
        self.assertNotIn("Tip:", stderr)
        self.assertNotIn("Traceback", stderr)

    def test_remote_ref_lookup_retries_a_failed_git_process(self) -> None:
        url = "https://example.invalid/acme/repo"
        command = ["git", "ls-remote", "--refs", "--", url, "refs/heads/main"]
        with (
            mock.patch(
                "subprocess.run",
                side_effect=[
                    subprocess.CalledProcessError(128, command),
                    subprocess.CompletedProcess(
                        command, 0, "abc\trefs/heads/main\n", ""
                    ),
                ],
            ) as git,
            mock.patch.object(workspace_sources_module.time, "sleep"),
        ):
            self.assertEqual(
                workspace_sources_module.advertised_refs(url, "refs/heads/main"),
                {"refs/heads/main"},
            )
        self.assertEqual(
            [call.args[0] for call in git.call_args_list], [command, command]
        )

    def test_git_fetch_uses_hardcoded_retries(self) -> None:
        source_path = self.root / "checkout"
        source_path.mkdir()
        source = workspace_sources_module.Source(
            name="acme/ExamplePack",
            path=source_path,
            remote=workspace_sources_module.Remote(
                name="origin",
                url="https://example.invalid/acme/ExamplePack.git",
                ref="main",
            ),
        )
        current_remote = subprocess.CompletedProcess(
            ["git"], 0, "https://example.invalid/acme/ExamplePack.git\0", ""
        )
        calls: list[list[str]] = []

        def fail_run(cmd, *, cwd=None, dry_run: bool = False, progress=None):
            calls.append(cmd)
            raise subprocess.CalledProcessError(128, cmd)

        stdout = io.StringIO()
        with (
            mock.patch.object(
                workspace_sources_module,
                "_source_ref_kind",
                return_value=("heads", source.remote),
            ),
            mock.patch.object(
                workspace_sources_module.subprocess,
                "run",
                side_effect=lambda cmd, **_kwargs: (
                    subprocess.CompletedProcess(cmd, 0, str(source_path) + "\n", "")
                    if "--show-toplevel" in cmd
                    else current_remote
                ),
            ),
            mock.patch.object(workspace_sources_module, "run", side_effect=fail_run),
            mock.patch.object(workspace_sources_module.time, "sleep"),
            contextlib.redirect_stdout(stdout),
            self.assertRaises(subprocess.CalledProcessError),
        ):
            workspace_sources_module.sync_source(
                source, dry_run=False, depth=1, progress=render_event
            )

        fetch_calls = [cmd for cmd in calls if cmd[:2] == ["git", "fetch"]]
        self.assertEqual(len(fetch_calls), 4)
        self.assertIn("retry 1/3 after git fetch failed", stdout.getvalue())
        self.assertIn("retry 3/3 after git fetch failed", stdout.getvalue())

    def test_git_clone_uses_hardcoded_retries(self) -> None:
        source = workspace_sources_module.Source(
            name="acme/ExamplePack",
            path=self.root / "checkouts/acme/ExamplePack",
            remote=workspace_sources_module.Remote(
                name="origin",
                url="https://example.invalid/acme/ExamplePack.git",
                ref="main",
            ),
        )
        calls: list[list[str]] = []

        def fail_run(cmd, *, cwd=None, dry_run: bool = False, progress=None):
            calls.append(cmd)
            raise subprocess.CalledProcessError(128, cmd)

        stdout = io.StringIO()
        with (
            mock.patch.object(workspace_sources_module, "run", side_effect=fail_run),
            mock.patch.object(workspace_sources_module.time, "sleep"),
            contextlib.redirect_stdout(stdout),
            self.assertRaises(subprocess.CalledProcessError),
        ):
            workspace_sources_module.sync_source(
                source, dry_run=False, depth=1, progress=render_event
            )

        clone_calls = [cmd for cmd in calls if cmd[:2] == ["git", "clone"]]
        self.assertEqual(len(clone_calls), 4)
        self.assertIn("retry 1/3 after git clone failed", stdout.getvalue())

    def test_sync_source_existing_checkout_uses_depth_on_fetch(self) -> None:
        source_path = self.root / "checkout"
        source_path.mkdir()
        source = workspace_sources_module.Source(
            name="acme/ExamplePack",
            path=source_path,
            remote=workspace_sources_module.Remote(
                name="origin",
                url="https://example.invalid/acme/ExamplePack.git",
                ref="main",
            ),
        )
        missing_remote = subprocess.CompletedProcess(["git"], 1, "", "")

        stdout = io.StringIO()
        with (
            mock.patch.object(workspace_sources_module, "git_ok", return_value=True),
            mock.patch.object(
                workspace_sources_module.subprocess,
                "run",
                side_effect=lambda cmd, **_kwargs: (
                    subprocess.CompletedProcess(cmd, 0, str(source_path) + "\n", "")
                    if "--show-toplevel" in cmd
                    else missing_remote
                ),
            ),
            contextlib.redirect_stdout(stdout),
        ):
            workspace_sources_module.sync_source(
                source, dry_run=True, depth=1, progress=render_event
            )

        self.assertIn("git fetch --depth 1 origin", stdout.getvalue())

    def test_profile_list_formats_profiles_sorted_by_name(self) -> None:
        (self.root / ".agents/config/hagency/profiles" / "alpha").mkdir()
        (self.root / ".agents/config/hagency/profiles" / "alpha" / "config.toml").write_text(
            textwrap.dedent(
                """
                name = "alpha"
                description = "Alpha profile."

                [skill.workbench]
                """
            ).lstrip(),
            encoding="utf-8",
        )

        stdout, _stderr = self.run_cli("config", "ls", "--profiles")
        lines = stdout.strip().splitlines()
        self.assertEqual(len(lines), 2)
        self.assertEqual(lines[0], "alpha\tAlpha profile.\tworkbench")
        self.assertEqual(lines[1], "content")
        stdout, _stderr = self.run_cli("config", "ls", "--profiles")
        self.assertIn("alpha\tAlpha profile.\tworkbench", stdout)

    def redirect_github_to_local(self, repo_url: str, origin: Path):
        return mock.patch.dict(
            os.environ,
            {
                "GIT_ALLOW_PROTOCOL": "file",
                "GIT_CONFIG_COUNT": "1",
                "GIT_CONFIG_KEY_0": f"url.{origin.as_uri()}.insteadOf",
                "GIT_CONFIG_VALUE_0": repo_url,
            },
        )

    def test_config_apply_reuses_a_source_registered_by_skill_add(self) -> None:
        repo = "https://github.com/acme/catalog.git"
        origin = self.root / "origin"
        self.run_git(None, "init", "-b", "main", str(origin))
        for name in ("one", "two"):
            self.write_skill(origin / "skills" / name)
        self.run_git(origin, "add", ".")
        self.commit_file(origin, "content", "skills")
        with self.redirect_github_to_local(repo, origin):
            self.run_cli(
                "skill", "add", "https://github.com/acme/catalog/tree/main/skills/two"
            )
            self.assertEqual(
                (self.root / ".agents/skills/two").resolve(),
                self.root / "checkouts/acme/catalog/skills/two",
            )
            self.assertFalse((self.root / ".agents/skills/one").exists())
        self.run_cli("config", "init", "-P", "review")
        (self.config_path.parent / "profiles/review/config.toml").write_text(
            '[skill."acme/catalog"]\ninclude = ["skills/one"]\n'
        )
        self.run_cli("c", "i", "-P", "review", "--copy", "-d", "consumer")
        self.assertTrue((self.root / "consumer/.agents/skills/one/SKILL.md").is_file())

    def test_skill_tree_preview_and_conflict_diagnostics_are_offline(self) -> None:
        url = "https://github.com/acme/catalog/tree/main/skills/one"
        before = self.config_path.read_bytes()
        with mock.patch(
            "subprocess.run", side_effect=AssertionError("preview ran Git")
        ):
            stdout, stderr = self.run_cli("skill", "add", url, "-n")
            self.assertIn("acme/catalog:skills/one", stdout)
            self.assertIn("assumes ref 'main'", stderr)
        self.assertEqual(self.config_path.read_bytes(), before)
        self.assertFalse((self.root / "checkouts").exists())
        with self.config_path.open("a", encoding="utf-8") as handle:
            handle.write(
                '\n[source."acme/catalog".remote]\nurl = "https://user:fixture-secret@github.com/acme/catalog.git"\nref = "stable"\n'
            )
        with mock.patch(
            "subprocess.run", side_effect=AssertionError("conflict ran Git")
        ):
            _, stderr = self.run_cli("skill", "add", url, expected=1)
        self.assertIn("https://github.com/acme/catalog.git", stderr)
        self.assertIn("ref 'stable'", stderr)
        self.assertIn("acme/catalog:<selector>", stderr)
        self.assertNotIn("fixture-secret", stderr)

    def test_profile_init_dir_discovers_skills_under_workspace_layout(self) -> None:
        profile_path = self.root / ".agents/config/hagency/profiles" / "content" / "config.toml"
        profile_path.write_text(
            textwrap.dedent(
                """
                name = "content"

                [skill.workbench]

                [skill.local-source]
                """
            ).lstrip(),
            encoding="utf-8",
        )
        target = self.root / "target"

        stdout, _stderr = self.run_cli("config", "apply", "-P", "content", "-d", str(target))
        self.assertIn("local-one", stdout)
        self.assertIn("external-one", stdout)
        self.assert_default_skill_link(target / ".agents" / "skills" / "local-one")
        self.assert_default_skill_link(target / ".agents" / "skills" / "external-one")

    def test_profile_init_path_is_exact_absolute_skills_directory(self) -> None:
        profile_path = self.root / ".agents/config/hagency/profiles" / "content" / "config.toml"
        profile_path.write_text(
            textwrap.dedent(
                """
                name = "content"

                [skill.local-source]
                include = ["nested"]
                """
            ).lstrip(),
            encoding="utf-8",
        )
        skills_dir = self.root / "custom" / "skills"

        self.run_cli("config", "apply", "-P", "content", "--path", str(skills_dir))

        destination = skills_dir / "external-one"
        self.assert_default_skill_link(destination)
        self.assertEqual(
            destination.resolve(),
            (self.root / "local-source" / "nested" / "external-one").resolve(),
        )
        self.assertFalse((skills_dir / ".agents").exists())

    def test_profile_init_relative_path_uses_invocation_cwd_with_explicit_root(
        self,
    ) -> None:
        profile_path = self.root / ".agents/config/hagency/profiles" / "content" / "config.toml"
        profile_path.write_text(
            textwrap.dedent(
                """
                name = "content"

                [skill.local-source]
                include = ["nested"]
                """
            ).lstrip(),
            encoding="utf-8",
        )
        invocation_cwd = self.root / "consumer"
        invocation_cwd.mkdir()

        self.run_cli(
            "config",
            "apply", "-P", "content",
            "--path",
            "shared/skills",
            "--root",
            str(self.root),
            cwd=invocation_cwd,
        )

        destination = invocation_cwd / "shared" / "skills" / "external-one"
        self.assert_default_skill_link(destination)
        self.assertFalse((self.root / "shared").exists())

    def test_profile_init_relative_dir_uses_invocation_cwd_with_explicit_root(
        self,
    ) -> None:
        profile_path = self.root / ".agents/config/hagency/profiles" / "content" / "config.toml"
        profile_path.write_text(
            textwrap.dedent(
                """
                name = "content"

                [skill.local-source]
                include = ["nested"]
                """
            ).lstrip(),
            encoding="utf-8",
        )
        invocation_cwd = self.root / "consumer"
        invocation_cwd.mkdir()

        self.run_cli(
            "config",
            "apply", "-P", "content",
            "--dir",
            "project",
            "--root",
            str(self.root),
            cwd=invocation_cwd,
        )

        destination = invocation_cwd / "project" / ".agents" / "skills" / "external-one"
        self.assert_default_skill_link(destination)
        self.assertFalse((self.root / "project").exists())

    def test_profile_apply_and_aliases_default_to_invocation_directory(self) -> None:
        profile_path = self.root / ".agents/config/hagency/profiles" / "content" / "config.toml"
        profile_path.write_text(
            'name = "content"\n\n[skill.local-source]\n', encoding="utf-8"
        )
        for group in ("config", "c"):
            for command in CommandGroup.command_names("config", "apply"):
                with self.subTest(group=group, command=command):
                    invocation_cwd = self.root / f"consumer-{group}-{command}"
                    invocation_cwd.mkdir()
                    self.run_cli(
                        group,
                        command,
                        "-P", "content",
                        "--root",
                        str(self.root),
                        cwd=invocation_cwd,
                    )

                    destination = invocation_cwd / ".agents/skills/external-one"
                    self.assert_default_skill_link(destination)
                    self.assertEqual(
                        destination.resolve(),
                        (self.root / "local-source/nested/external-one").resolve(),
                    )
        self.assertFalse((self.root / ".agents/skills").exists())

    def test_profile_apply_default_destination_dry_run_does_not_write(self) -> None:
        profile_path = self.root / ".agents/config/hagency/profiles" / "content" / "config.toml"
        profile_path.write_text(
            'name = "content"\n\n[skill.local-source]\n', encoding="utf-8"
        )
        stdout, _stderr = self.run_cli("c", "i", "-P", "content", "--dry-run")

        self.assertIn(str(self.root / ".agents/skills/external-one"), stdout)
        self.assertFalse((self.root / ".agents/skills").exists())

    def test_profile_apply_reports_empty_profile_destination_from_home(self) -> None:
        home = self.root / "home"
        home.mkdir()
        for flags in ((), ("--dry-run",)):
            with self.subTest(flags=flags):
                with mock.patch.object(Path, "home", return_value=home):
                    stdout, stderr = self.run_cli(
                        "config",
                        "apply", "-P", "content",
                        "--root",
                        str(self.root),
                        *flags,
                        cwd=home,
                    )
                self.assertIn(f"Skills destination: {home / '.agents/skills'}", stdout)
                self.assertEqual(stderr, "")
                self.assertFalse((home / ".agents").exists())

    def test_profile_init_rejects_path_and_dir_together(self) -> None:
        _stdout, stderr = self.run_cli(
            "config",
            "apply", "-P", "content",
            "--path",
            str(self.root / "skills"),
            "--dir",
            str(self.root / "project"),
            expected=2,
        )

        self.assertIn("options are mutually exclusive", stderr)

    def test_install_commands_reject_non_directory_skills_destination(self) -> None:
        destination = self.root / "not-a-directory"
        destination.write_text("keep\n", encoding="utf-8")
        commands = (
            ("config", "apply", "-P", "content", "--path", str(destination)),
            ("skill", "add", "external-one", "--path", str(destination)),
        )

        for command in commands:
            with self.subTest(command=command):
                _stdout, stderr = self.run_cli(*command, expected=1)
                self.assertIn(
                    f"skills destination is not a directory: {destination}", stderr
                )

        self.assertEqual(destination.read_text(encoding="utf-8"), "keep\n")

    def test_skill_add_dry_run_rejects_non_directory_destination_ancestor(self) -> None:
        blocker = self.root / "blocker"
        blocker.write_text("keep\n", encoding="utf-8")

        _stdout, stderr = self.run_cli(
            "skill",
            "add",
            "external-one",
            "--path",
            str(blocker / "skills"),
            "--dry-run",
            expected=1,
        )

        self.assertIn(f"skills destination is not a directory: {blocker}", stderr)
        self.assertNotIn("Traceback", stderr)
        self.assertEqual(blocker.read_text(encoding="utf-8"), "keep\n")

    def test_install_commands_reject_broken_skills_destination_symlink(self) -> None:
        destination = self.root / "broken-skills"
        target = self.root / "missing-skills"
        target.mkdir()
        directory_link(destination, target)
        target.rmdir()
        kind = "junction" if os.name == "nt" else "symlink"
        commands = (
            ("config", "apply", "-P", "content", "--path", str(destination)),
            ("skill", "add", "external-one", "--path", str(destination)),
        )

        for command in commands:
            with self.subTest(command=command):
                _stdout, stderr = self.run_cli(*command, expected=1)
                self.assertIn(
                    f"skills destination is a broken {kind}: {destination}", stderr
                )

        self.assert_default_skill_link(destination)
        self.assertFalse(destination.exists())

    def test_profile_init_copy_mode_creates_independent_skill_directory(self) -> None:
        profile_path = self.root / ".agents/config/hagency/profiles" / "content" / "config.toml"
        profile_path.write_text(
            textwrap.dedent(
                """
                name = "content"

                [skill.local-source]
                include = ["nested"]
                """
            ).lstrip(),
            encoding="utf-8",
        )
        skills_dir = self.root / "target" / "skills"

        stdout, _stderr = self.run_cli(
            "config", "apply", "-P", "content", "-p", str(skills_dir), "-cp"
        )

        copied = skills_dir / "external-one"
        source = self.root / "local-source" / "nested" / "external-one"
        self.assertIn("copy", stdout)
        self.assertTrue(copied.is_dir())
        self.assertFalse(copied.is_symlink())
        self.assertTrue((copied / "SKILL.md").exists())

        (copied / "local-note.md").write_text("target-only\n", encoding="utf-8")
        self.assertFalse((source / "local-note.md").exists())

    def test_profile_init_symlink_dry_run_uses_shell_neutral_output(self) -> None:
        profile_path = self.root / ".agents/config/hagency/profiles" / "content" / "config.toml"
        profile_path.write_text(
            textwrap.dedent(
                """
                name = "content"

                [skill.local-source]
                include = ["nested"]
                """
            ).lstrip(),
            encoding="utf-8",
        )
        target = self.root / "target"

        stdout, _stderr = self.run_cli(
            "config", "apply", "-P", "content", "-d", str(target), "--dry-run"
        )

        self.assertIn("junction" if os.name == "nt" else "link", stdout)
        self.assertNotIn("ln -s", stdout)
        self.assertFalse((target / ".agents" / "skills" / "external-one").exists())

    def test_profile_init_link_mode_copy_dry_run_does_not_create_destination(
        self,
    ) -> None:
        profile_path = self.root / ".agents/config/hagency/profiles" / "content" / "config.toml"
        profile_path.write_text(
            textwrap.dedent(
                """
                name = "content"

                [skill.local-source]
                include = ["nested"]
                """
            ).lstrip(),
            encoding="utf-8",
        )
        target = self.root / "target"

        stdout, _stderr = self.run_cli(
            "config",
            "apply", "-P", "content",
            "-d",
            str(target),
            "--link-mode",
            "copy",
            "--dry-run",
        )

        self.assertIn("copy", stdout)
        self.assertNotIn("ln -s", stdout)
        self.assertFalse((target / ".agents" / "skills" / "external-one").exists())

    def test_profile_init_windows_default_uses_junction(self) -> None:
        profile_path = self.root / ".agents/config/hagency/profiles" / "content" / "config.toml"
        profile_path.write_text(
            textwrap.dedent(
                """
                name = "content"

                [skill.local-source]
                include = ["nested"]
                """
            ).lstrip(),
            encoding="utf-8",
        )
        skills_dir = self.root / "target" / "skills"

        with (
            mock.patch.object(
                workspace_skills_module, "is_windows_platform", return_value=True
            ),
            mock.patch.object(
                workspace_skills_module, "create_windows_junction"
            ) as create_junction,
        ):
            stdout, _stderr = self.run_cli(
                "config", "apply", "-P", "content", "-p", str(skills_dir)
            )

        self.assertIn("junction", stdout)
        create_junction.assert_called_once_with(
            skills_dir / "external-one",
            (self.root / "local-source" / "nested" / "external-one").resolve(),
        )

    def test_windows_junction_paths_are_not_parsed_as_powershell_code(self) -> None:
        link = self.root / "测试 User & link's [x]"
        target = Path(r"D:\Source Trees\pack;name\$literal's")

        def create_staged_link(command, *, env, **kwargs):
            Path(env["HAGENCY_JUNCTION_LINK"]).mkdir()
            return subprocess.CompletedProcess(command, 0)

        with (
            mock.patch.dict(
                files_links_module.os.environ,
                {"HAGENCY_TEST_SENTINEL": "kept"},
                clear=True,
            ),
            mock.patch.object(
                files_links_module.subprocess,
                "run",
                side_effect=create_staged_link,
            ) as run,
        ):
            files_links_module.create_windows_junction(link, target)

            self.assertNotIn("HAGENCY_JUNCTION_LINK", files_links_module.os.environ)
            self.assertNotIn("HAGENCY_JUNCTION_TARGET", files_links_module.os.environ)

        run.assert_called_once()
        command = run.call_args.args[0]
        self.assertEqual(
            command[:4], ["powershell", "-NoProfile", "-NonInteractive", "-Command"]
        )
        self.assertEqual(len(command), 5)
        self.assertIn("New-Item -ItemType Junction", command[4])
        self.assertNotIn(str(link), command[4])
        self.assertNotIn(str(target), command[4])
        child_env = run.call_args.kwargs["env"]
        self.assertEqual(child_env["HAGENCY_TEST_SENTINEL"], "kept")
        staging_link = Path(child_env["HAGENCY_JUNCTION_LINK"])
        self.assertEqual(staging_link.parent.parent, link.parent)
        self.assertFalse(staging_link.parent.exists())
        self.assertTrue(link.is_dir())
        self.assertEqual(child_env["HAGENCY_JUNCTION_TARGET"], str(target))
        self.assertTrue(run.call_args.kwargs["check"])
        self.assertEqual(run.call_args.kwargs["encoding"], "utf-8")

    def test_profile_init_windows_junction_dry_run_does_not_call_powershell(
        self,
    ) -> None:
        profile_path = self.root / ".agents/config/hagency/profiles" / "content" / "config.toml"
        profile_path.write_text(
            textwrap.dedent(
                """
                name = "content"

                [skill.local-source]
                include = ["nested"]
                """
            ).lstrip(),
            encoding="utf-8",
        )
        target = self.root / "target"

        with (
            mock.patch.object(
                workspace_skills_module, "is_windows_platform", return_value=True
            ),
            mock.patch.object(
                workspace_skills_module, "create_windows_junction"
            ) as create_junction,
        ):
            stdout, _stderr = self.run_cli(
                "config", "apply", "-P", "content", "-d", str(target), "--dry-run"
            )

        self.assertIn("junction", stdout)
        create_junction.assert_not_called()
        self.assertFalse((target / ".agents" / "skills" / "external-one").exists())

    def test_profile_init_explicit_junction_is_windows_only(self) -> None:
        profile_path = self.root / ".agents/config/hagency/profiles" / "content" / "config.toml"
        profile_path.write_text(
            textwrap.dedent(
                """
                name = "content"

                [skill.local-source]
                include = ["nested"]
                """
            ).lstrip(),
            encoding="utf-8",
        )

        with mock.patch.object(
            workspace_skills_module, "is_windows_platform", return_value=False
        ):
            _stdout, stderr = self.run_cli(
                "config",
                "apply", "-P", "content",
                "-d",
                str(self.root / "target"),
                "--link-mode",
                "junction",
                expected=1,
            )

        self.assertIn("skill link mode junction is only supported on Windows", stderr)

    def test_profile_init_copy_refuses_existing_destination(self) -> None:
        profile_path = self.root / ".agents/config/hagency/profiles" / "content" / "config.toml"
        profile_path.write_text(
            textwrap.dedent(
                """
                name = "content"

                [skill.local-source]
                include = ["nested"]
                """
            ).lstrip(),
            encoding="utf-8",
        )
        target = self.root / "target"
        self.run_cli("config", "apply", "-P", "content", "-d", str(target), "-cp")
        copied = target / ".agents" / "skills" / "external-one"
        marker = copied / "local-note.md"
        marker.write_text("keep\n", encoding="utf-8")

        _stdout, stderr = self.run_cli(
            "config", "apply", "-P", "content", "-d", str(target), "-cp", expected=1
        )

        self.assertIn("refusing to overwrite existing skill destination", stderr)
        self.assertEqual(marker.read_text(encoding="utf-8"), "keep\n")

    def test_profile_init_copy_conflicts_with_explicit_link_modes(self) -> None:
        for link_mode in ("symlink", "junction"):
            with self.subTest(link_mode=link_mode):
                _stdout, stderr = self.run_cli(
                    "config",
                    "apply", "-P", "content",
                    "-d",
                    str(self.root / "target"),
                    "-cp",
                    "--link-mode",
                    link_mode,
                    expected=2,
                )

            self.assertIn(
                "--copy, --link-mode", stderr
            )

    def test_profile_apply_copy_long_and_short_options_are_equivalent(self) -> None:
        args = ("config", "apply", "-P", "content", "-d", str(self.root / "target"), "-n")
        self.assertEqual(self.run_cli(*args, "--copy"), self.run_cli(*args, "-cp"))
        self.assertFalse((self.root / "target").exists())

    def test_profile_init_windows_symlink_error_mentions_administrator_mode(
        self,
    ) -> None:
        profile_path = self.root / ".agents/config/hagency/profiles" / "content" / "config.toml"
        profile_path.write_text(
            textwrap.dedent(
                """
                name = "content"

                [skill.local-source]
                include = ["nested"]
                """
            ).lstrip(),
            encoding="utf-8",
        )

        with (
            mock.patch.object(
                workspace_skills_module, "is_windows_platform", return_value=True
            ),
            mock.patch.object(
                workspace_skills_module.os,
                "symlink",
                side_effect=OSError("permission denied"),
            ),
        ):
            _stdout, stderr = self.run_cli(
                "config",
                "apply", "-P", "content",
                "-d",
                str(self.root / "target"),
                "--link-mode",
                "symlink",
                expected=1,
            )

        self.assertIn("could not create symlink", stderr)
        self.assertIn("PowerShell or Git Bash as Administrator", stderr)
        self.assertIn("--link-mode junction", stderr)
        self.assertIn("-cp", stderr)

    def test_duplicate_discovered_skill_names_prompt_for_source(self) -> None:
        selected = self.root / "local-source" / "other" / "external-one"
        self.write_skill(selected)
        profile_path = self.root / ".agents/config/hagency/profiles" / "content" / "config.toml"
        profile_path.write_text(
            textwrap.dedent(
                """
                name = "content"

                [skill.local-source]
                """
            ).lstrip(),
            encoding="utf-8",
        )

        prompt = mock.Mock()
        prompt.unsafe_ask.return_value = selected
        with (
            mock.patch.object(
                commands_skill_ui_module.QuestionarySkillConflictUI,
                "is_interactive",
                return_value=True,
            ),
            mock.patch("questionary.select", return_value=prompt) as select,
        ):
            stdout, _stderr = self.run_cli(
                "config", "apply", "-P", "content", "-d", str(self.root / "target")
            )

        installed = self.root / "target" / ".agents" / "skills" / "external-one"
        self.assertIn("external-one", stdout)
        self.assertEqual(installed.resolve(), selected.resolve())
        select.assert_called_once()
        choices = select.call_args.kwargs["choices"]
        self.assertEqual(
            [choice.value for choice in choices],
            [
                self.root / "local-source" / "nested" / "external-one",
                selected,
            ],
        )
        prompt.unsafe_ask.assert_called_once_with()

    def test_duplicate_discovered_skill_names_fail_without_terminal(self) -> None:
        self.write_skill(self.root / "local-source" / "other" / "external-one")
        profile_path = self.root / ".agents/config/hagency/profiles" / "content" / "config.toml"
        profile_path.write_text(
            textwrap.dedent(
                """
                name = "content"

                [skill.local-source]
                """
            ).lstrip(),
            encoding="utf-8",
        )

        with mock.patch.object(
            commands_skill_ui_module.QuestionarySkillConflictUI,
            "is_interactive",
            return_value=False,
        ):
            _stdout, stderr = self.run_cli(
                "config",
                "apply", "-P", "content",
                "-d",
                str(self.root / "target"),
                expected=1,
            )

        self.assertIn("duplicate discovered skill name", stderr)
        self.assertIn("rerun in an interactive terminal", stderr)

    def test_duplicate_discovered_skill_names_dry_run_previews_without_terminal(
        self,
    ) -> None:
        other = self.root / "local-source" / "other" / "external-one"
        self.write_skill(other)
        profile_path = self.root / ".agents/config/hagency/profiles" / "content" / "config.toml"
        profile_path.write_text(
            textwrap.dedent(
                """
                name = "content"

                [skill.local-source]
                """
            ).lstrip(),
            encoding="utf-8",
        )

        with mock.patch.object(
            commands_skill_ui_module.QuestionarySkillConflictUI,
            "is_interactive",
            return_value=False,
        ):
            stdout, stderr = self.run_cli(
                "config",
                "apply", "-P", "content",
                "-d",
                str(self.root / "target"),
                "--dry-run",
            )

        self.assertEqual(stderr, "")
        self.assertIn("conflict 'external-one'", stdout)
        self.assertIn(
            str(self.root / "local-source" / "nested" / "external-one"), stdout
        )
        self.assertIn(str(other), stdout)
        self.assertFalse((self.root / "target").exists())

    def test_duplicate_discovered_skill_names_across_sources_show_source_labels(
        self,
    ) -> None:
        first = self.root / "local-source" / "nested" / "external-one"
        second = self.root / "second-source" / "external-one"
        self.write_skill(second)
        self.config_path.write_text(
            textwrap.dedent(
                """
                [defaults]
                checkout_dir = "checkouts"

                [source.local-source]
                path = "local-source"

                [source.second-source]
                path = "second-source"
                """
            ).lstrip(),
            encoding="utf-8",
        )
        profile_path = self.root / ".agents/config/hagency/profiles" / "content" / "config.toml"
        profile_path.write_text(
            textwrap.dedent(
                """
                name = "content"

                [skill.local-source]

                [skill.second-source]
                """
            ).lstrip(),
            encoding="utf-8",
        )

        prompt = mock.Mock()
        prompt.unsafe_ask.return_value = second
        with (
            mock.patch.object(
                commands_skill_ui_module.QuestionarySkillConflictUI,
                "is_interactive",
                return_value=True,
            ),
            mock.patch("questionary.select", return_value=prompt) as select,
        ):
            self.run_cli("config", "apply", "-P", "content", "-d", str(self.root / "target"))

        choices = select.call_args.kwargs["choices"]
        self.assertEqual(
            [choice.title for choice in choices],
            [f"local-source: {first}", f"second-source: {second}"],
        )
        installed = self.root / "target" / ".agents" / "skills" / "external-one"
        self.assertEqual(installed.resolve(), second.resolve())

    def test_duplicate_discovered_skill_prompt_terminal_error_is_clean(self) -> None:
        self.write_skill(self.root / "local-source" / "other" / "external-one")
        profile_path = self.root / ".agents/config/hagency/profiles" / "content" / "config.toml"
        profile_path.write_text(
            textwrap.dedent(
                """
                name = "content"

                [skill.local-source]
                """
            ).lstrip(),
            encoding="utf-8",
        )

        prompt = mock.Mock()
        prompt.unsafe_ask.side_effect = OSError("terminal unavailable")
        with (
            mock.patch.object(
                commands_skill_ui_module.QuestionarySkillConflictUI,
                "is_interactive",
                return_value=True,
            ),
            mock.patch("questionary.select", return_value=prompt),
        ):
            _stdout, stderr = self.run_cli(
                "config",
                "apply", "-P", "content",
                "-d",
                str(self.root / "target"),
                expected=1,
            )

        self.assertIn("interactive skill source selection failed", stderr)
        self.assertIn("terminal unavailable", stderr)
        self.assertFalse((self.root / "target").exists())

    def test_duplicate_discovered_skill_selection_can_be_cancelled(self) -> None:
        self.write_skill(self.root / "local-source" / "other" / "external-one")
        profile_path = self.root / ".agents/config/hagency/profiles" / "content" / "config.toml"
        profile_path.write_text(
            textwrap.dedent(
                """
                name = "content"

                [skill.local-source]
                """
            ).lstrip(),
            encoding="utf-8",
        )

        prompt = mock.Mock()
        prompt.unsafe_ask.return_value = None
        with (
            mock.patch.object(
                commands_skill_ui_module.QuestionarySkillConflictUI,
                "is_interactive",
                return_value=True,
            ),
            mock.patch("questionary.select", return_value=prompt),
        ):
            _stdout, stderr = self.run_cli(
                "config",
                "apply", "-P", "content",
                "-d",
                str(self.root / "target"),
                expected=1,
            )

        self.assertIn("skill source selection cancelled", stderr)
        self.assertFalse((self.root / "target").exists())

    def test_duplicate_selection_of_same_skill_path_is_deduplicated(self) -> None:
        profile_path = self.root / ".agents/config/hagency/profiles" / "content" / "config.toml"
        profile_path.write_text(
            textwrap.dedent(
                """
                name = "content"

                [skill.local-source]
                include = ["*", "nested/external-one"]
                """
            ).lstrip(),
            encoding="utf-8",
        )

        with mock.patch.object(
            commands_skill_ui_module.QuestionarySkillConflictUI, "select"
        ) as select:
            self.run_cli("config", "apply", "-P", "content", "-d", str(self.root / "target"))

        installed = self.root / "target" / ".agents" / "skills" / "external-one"
        self.assertEqual(
            installed.resolve(),
            (self.root / "local-source" / "nested" / "external-one").resolve(),
        )
        select.assert_not_called()

    def test_skill_include_accepts_prefix_path(self) -> None:
        profile_path = self.root / ".agents/config/hagency/profiles" / "content" / "config.toml"
        profile_path.write_text(
            textwrap.dedent(
                """
                name = "content"

                [skill.local-source]
                include = ["nested"]
                """
            ).lstrip(),
            encoding="utf-8",
        )
        target = self.root / "target"

        stdout, _stderr = self.run_cli("config", "apply", "-P", "content", "-d", str(target))
        self.assertIn("external-one", stdout)
        self.assert_default_skill_link(target / ".agents" / "skills" / "external-one")

    def test_skill_include_star_and_exclude(self) -> None:
        self.write_skill(self.root / "local-source" / "nested" / "external-two")
        profile_path = self.root / ".agents/config/hagency/profiles" / "content" / "config.toml"
        profile_path.write_text(
            textwrap.dedent(
                """
                name = "content"

                [skill.local-source]
                include = ["*"]
                exclude = ["external-two"]
                """
            ).lstrip(),
            encoding="utf-8",
        )
        target = self.root / "target"

        stdout, _stderr = self.run_cli("config", "apply", "-P", "content", "-d", str(target))
        self.assertIn("external-one", stdout)
        self.assertNotIn("external-two", stdout)
        self.assert_default_skill_link(target / ".agents" / "skills" / "external-one")
        self.assertFalse((target / ".agents" / "skills" / "external-two").exists())

    def test_skill_add_installs_unique_name_under_invocation_cwd(self) -> None:
        invocation_cwd = self.root / "projects" / "example"
        invocation_cwd.mkdir(parents=True)

        stdout, stderr = self.run_cli(
            "skill", "add", "external-one", cwd=invocation_cwd
        )

        destination = invocation_cwd / ".agents" / "skills" / "external-one"
        self.assertEqual(stderr, "")
        action = "junction" if os.name == "nt" else "link"
        self.assertIn(f"{action} {destination} ->", stdout)
        self.assert_default_skill_link(destination)
        self.assertEqual(
            destination.resolve(),
            (self.root / "local-source" / "nested" / "external-one").resolve(),
        )

    def test_skill_add_root_only_affects_discovery_and_default_destination(
        self,
    ) -> None:
        invocation_cwd = self.root / "consumer"
        invocation_cwd.mkdir()

        self.run_cli(
            "skill",
            "add",
            "local-source:nested/external-one",
            "--root",
            str(self.root),
            cwd=invocation_cwd,
        )

        destination = invocation_cwd / ".agents" / "skills" / "external-one"
        self.assert_default_skill_link(destination)
        self.assertEqual(
            destination.resolve(),
            (self.root / "local-source" / "nested" / "external-one").resolve(),
        )

    def test_skill_add_path_is_exact_absolute_skills_directory(self) -> None:
        skills_dir = self.root / "custom" / "skills"

        self.run_cli("skill", "add", "external-one", "-p", str(skills_dir))

        destination = skills_dir / "external-one"
        self.assert_default_skill_link(destination)
        self.assertEqual(
            destination.resolve(),
            (self.root / "local-source" / "nested" / "external-one").resolve(),
        )
        self.assertFalse((skills_dir / ".agents").exists())

    def test_skill_add_relative_path_uses_invocation_cwd(self) -> None:
        invocation_cwd = self.root / "consumer"
        invocation_cwd.mkdir()

        self.run_cli(
            "skill",
            "add",
            "external-one",
            "--path",
            "shared/skills",
            cwd=invocation_cwd,
        )

        destination = invocation_cwd / "shared" / "skills" / "external-one"
        self.assert_default_skill_link(destination)
        self.assertFalse((self.root / "shared").exists())

    def test_skill_add_path_expands_user_home(self) -> None:
        home = self.root / "user-home"

        with mock.patch.dict(os.environ, {"HOME": str(home), "USERPROFILE": str(home)}):
            self.run_cli("skill", "add", "external-one", "--path", "~/shared-skills")

        destination = home / "shared-skills" / "external-one"
        self.assert_default_skill_link(destination)
        self.assertEqual(
            destination.resolve(),
            (self.root / "local-source" / "nested" / "external-one").resolve(),
        )

    def test_skill_add_dir_installs_under_workspace_layout(self) -> None:
        target_workspace = self.root / "consumer-project"

        self.run_cli("skill", "add", "external-one", "-d", str(target_workspace))

        destination = target_workspace / ".agents" / "skills" / "external-one"
        self.assert_default_skill_link(destination)
        self.assertEqual(
            destination.resolve(),
            (self.root / "local-source" / "nested" / "external-one").resolve(),
        )

    def test_skill_add_destination_options_are_mutually_exclusive(self) -> None:
        conflicts = (
            ("--path", str(self.root / "skills"), "--dir", str(self.root / "project")),
            ("--path", str(self.root / "skills"), "--global"),
            ("--dir", str(self.root / "project"), "--global"),
        )

        for options in conflicts:
            with self.subTest(options=options):
                _stdout, stderr = self.run_cli(
                    "skill", "add", "external-one", *options, expected=2
                )
                self.assertIn("options are mutually exclusive", stderr)

    def test_skill_add_global_installs_under_user_home(self) -> None:
        home = self.root / "user-home"
        invocation_cwd = self.root / "consumer"
        invocation_cwd.mkdir()

        with mock.patch.object(Path, "home", return_value=home):
            self.run_cli("skill", "add", "local-one", "-g", cwd=invocation_cwd)

        destination = home / ".agents" / "skills" / "local-one"
        self.assert_default_skill_link(destination)
        self.assertEqual(
            destination.resolve(), (self.root / "skills" / "local-one").resolve()
        )
        self.assertFalse((invocation_cwd / ".agents").exists())

    def test_skill_add_dry_run_does_not_create_destination(self) -> None:
        invocation_cwd = self.root / "consumer"
        invocation_cwd.mkdir()

        stdout, _stderr = self.run_cli(
            "skill",
            "add",
            "external-one",
            "--path",
            "planned/skills",
            "--dry-run",
            cwd=invocation_cwd,
        )

        destination = invocation_cwd / "planned" / "skills" / "external-one"
        action = "junction" if os.name == "nt" else "link"
        self.assertIn(f"{action} {destination} ->", stdout)
        self.assertFalse((invocation_cwd / "planned").exists())

    def test_skill_add_rejects_source_only_wildcard_and_ambiguous_references(
        self,
    ) -> None:
        stdout, stderr = self.run_cli("skill", "add", "local-source")
        self.assertEqual(stderr, "")
        self.assertIn("external-one", stdout)

        self.write_skill(self.root / "local-source" / "other" / "external-two")
        _stdout, stderr = self.run_cli("skill", "add", "local-source:*", expected=1)
        self.assertIn(
            "skill reference 'local-source:*' matched 2 skills; choose one exact SOURCE:selector",
            stderr,
        )

        self.write_skill(self.root / "skills" / "external-one")
        _stdout, stderr = self.run_cli("skill", "add", "external-one", expected=1)
        self.assertIn("skill name 'external-one' is ambiguous. Choose one:", stderr)
        self.assertIn("hgc skill add workbench:skills/external-one", stderr)
        self.assertIn("hgc skill add local-source:nested/external-one", stderr)

    def test_skill_add_reports_unknown_and_unsynced_references(self) -> None:
        _stdout, stderr = self.run_cli("skill", "add", "missing", expected=1)
        self.assertIn("unknown source or skill: missing", stderr)

        self.append_remote_source("acme/ExamplePack")
        stdout, stderr = self.run_cli(
            "skill", "add", "acme/ExamplePack:missing", "--dry-run"
        )
        self.assertIn("not yet verified", stdout)
        self.assertEqual(stderr, "")

    def test_skill_add_is_idempotent_retargets_links_and_refuses_real_destinations(
        self,
    ) -> None:
        invocation_cwd = self.root / "consumer"
        invocation_cwd.mkdir()

        self.run_cli(
            "skill", "add", "local-source:nested/external-one", cwd=invocation_cwd
        )
        stdout, _stderr = self.run_cli(
            "skill",
            "add",
            "local-source:nested/external-one",
            cwd=invocation_cwd,
        )
        destination = invocation_cwd / ".agents" / "skills" / "external-one"
        self.assertIn(f"ok {destination} ->", stdout)

        workspace_skill = self.root / "skills" / "external-one"
        self.write_skill(workspace_skill)
        stdout, _stderr = self.run_cli(
            "skill",
            "add",
            "workbench:skills/external-one",
            cwd=invocation_cwd,
        )
        self.assertIn(f"remove {destination}", stdout)
        self.assertEqual(destination.resolve(), workspace_skill.resolve())

        destination.unlink()
        destination.mkdir()
        (destination / "keep.txt").write_text("keep", encoding="utf-8")
        _stdout, stderr = self.run_cli(
            "skill",
            "add",
            "local-source:nested/external-one",
            cwd=invocation_cwd,
            expected=1,
        )
        mode = "junction" if os.name == "nt" else "symlink"
        self.assertIn(f"refusing to overwrite non-{mode}", stderr)
        self.assertEqual((destination / "keep.txt").read_text(encoding="utf-8"), "keep")

    def test_skill_add_uses_windows_junction_materialization(self) -> None:
        invocation_cwd = self.root / "consumer"
        invocation_cwd.mkdir()

        with (
            mock.patch.object(
                workspace_skills_module, "is_windows_platform", return_value=True
            ),
            mock.patch.object(
                workspace_skills_module, "create_windows_junction"
            ) as create_junction,
        ):
            self.run_cli("skill", "add", "external-one", cwd=invocation_cwd)

        create_junction.assert_called_once_with(
            invocation_cwd / ".agents" / "skills" / "external-one",
            (self.root / "local-source" / "nested" / "external-one").resolve(),
        )

    def test_skill_list_default_scans_workspace_and_sources(self) -> None:
        stdout, stderr = self.run_cli("skill", "list")
        self.assertEqual(
            stdout.splitlines(),
            ["workbench:skills/local-one", "local-source:nested/external-one"],
        )
        self.assertEqual(stderr, "")
        self.assertEqual(self.run_cli("skill", "ls"), (stdout, stderr))

    def test_skill_list_empty_selection_has_empty_stdout(self) -> None:
        self.assertEqual(self.run_cli("skill", "ls", "--profile", "content"), ("", ""))

    def test_listed_references_select_the_exact_directory_in_add(self) -> None:
        source = self.root / "local-source"
        self.write_skill(source)
        self.write_skill(source / "plugins/external-one")
        expected = {
            "local-source:.": source,
            "local-source:nested/external-one": source / "nested/external-one",
            "local-source:plugins/external-one": source / "plugins/external-one",
        }
        listed, stderr = self.run_cli("skill", "ls", "--source", "local-source")
        self.assertEqual(stderr, "")
        self.assertCountEqual(listed.splitlines(), expected)
        for reference in listed.splitlines():
            with self.subTest(reference=reference):
                preview, stderr = self.run_cli("skill", "add", reference, "--dry-run")
                self.assertEqual(stderr, "")
                self.assertEqual(
                    [
                        line.split(" -> ", 1)[1]
                        for line in preview.splitlines()
                        if " -> " in line
                    ],
                    [str(expected[reference].resolve())],
                )

    def test_skill_list_source_filters(self) -> None:
        stdout, _stderr = self.run_cli("skill", "list", "--source", "workbench")

        self.assertIn("workbench:skills/local-one", stdout)
        self.assertNotIn("local-source:nested/external-one", stdout)

        stdout, _stderr = self.run_cli("skill", "list", "-S", "local-source")

        self.assertIn("local-source:nested/external-one", stdout)
        self.assertNotIn("workbench:skills/local-one", stdout)

    def test_skill_list_multiple_source_filters_preserve_order_and_dedupe(self) -> None:
        stdout, _stderr = self.run_cli(
            "skill",
            "list",
            "-S",
            "local-source",
            "-S",
            "workbench",
            "-S",
            "local-source",
        )
        lines = stdout.strip().splitlines()

        self.assertEqual(
            lines, ["local-source:nested/external-one", "workbench:skills/local-one"]
        )

    def test_skill_list_profile_applies_include_and_exclude(self) -> None:
        self.write_skill(self.root / "local-source" / "nested" / "external-two")
        profile_path = self.root / ".agents/config/hagency/profiles" / "content" / "config.toml"
        profile_path.write_text(
            textwrap.dedent(
                """
                name = "content"

                [skill.workbench]
                include = ["skills/local-one"]

                [skill.local-source]
                include = ["*"]
                exclude = ["external-two"]
                """
            ).lstrip(),
            encoding="utf-8",
        )

        stdout, _stderr = self.run_cli("skill", "list", "--profile", "content")

        self.assertIn("workbench:skills/local-one", stdout)
        self.assertIn("local-source:nested/external-one", stdout)
        self.assertNotIn("external-two", stdout)

    def test_skill_list_profile_and_source_filter_intersect(self) -> None:
        profile_path = self.root / ".agents/config/hagency/profiles" / "content" / "config.toml"
        profile_path.write_text(
            textwrap.dedent(
                """
                name = "content"

                [skill.workbench]
                include = ["skills/local-one"]

                [skill.local-source]
                include = ["nested"]
                """
            ).lstrip(),
            encoding="utf-8",
        )

        stdout, _stderr = self.run_cli(
            "skill", "list", "-P", "content", "-S", "local-source"
        )
        self.assertEqual(
            stdout,
            self.run_cli(
                "skill", "list", "--profile", "content", "--source", "local-source"
            )[0],
        )

        self.assertIn("local-source:nested/external-one", stdout)
        self.assertNotIn("workbench:skills/local-one", stdout)

    def test_skill_list_profile_can_show_duplicate_star_matches(self) -> None:
        self.write_skill(self.root / "local-source" / "other" / "external-one")
        profile_path = self.root / ".agents/config/hagency/profiles" / "content" / "config.toml"
        profile_path.write_text(
            textwrap.dedent(
                """
                name = "content"

                [skill.local-source]
                """
            ).lstrip(),
            encoding="utf-8",
        )

        stdout, _stderr = self.run_cli("skill", "list", "-P", "content")

        self.assertIn("local-source:nested/external-one", stdout)
        self.assertIn("local-source:other/external-one", stdout)

    def test_archive_discovery_exact_paths_and_completion(self):
        for folder in ("Archive", "ARCHIVED", "deprecated", "archive-tools"):
            self.write_skill(self.root / "skills" / folder / folder.lower())
        self.write_skill(self.root / "skills/deprecated/local-one")
        rows, stderr = self.run_cli("skill", "list", "-S", "workbench")
        self.assertEqual(stderr, "")
        self.assertIn("archive-tools/archive-tools", rows)
        for folder in ("Archive", "ARCHIVED", "deprecated"):
            self.assertNotIn(f"skills/{folder}/", rows)
        for words in ("hgc skill add ", "hgc skill add ./skills/"):
            values, stderr = self.complete_bash(words, 3)
            self.assertFalse(any("deprecated" in value for value in values))
            self.assertEqual(stderr, "")
        for args in (("local-one",), ("workbench", "--all")):
            stdout, stderr = self.run_cli("skill", "add", *args, "--dry-run")
            self.assertNotIn("deprecated", stdout + stderr)
        for value in ("archived", "./skills/ARCHIVED", "workbench:skills/Archive"):
            self.run_cli("skill", "add", value, "--dry-run", expected=1)
        for args in (
            ("workbench:skills/deprecated/local-one",),
            ("workbench", "--skill", "skills/deprecated/local-one"),
            ("./skills/deprecated/local-one",),
        ):
            stdout, stderr = self.run_cli("skill", "add", *args, "--dry-run")
            self.assertIn("local-one", stdout)
            self.assertIn(
                "Warning: deprecated skill workbench:skills/deprecated/local-one",
                stderr,
            )
        _, error = self.run_cli(
            "skill",
            "add",
            "./skills/Archive",
            "--skill",
            "skills/deprecated/local-one",
            "--dry-run",
            expected=1,
        )
        self.assertIn("outside the input directory", error)

    def test_archived_local_alias_reports_one_warning(self):
        checkout = self.root / "local-source"
        registered = self.root / "archive/registered"
        alias = self.root / "deprecated/input"
        for link in (registered, alias):
            link.parent.mkdir()
            directory_link(link, checkout)
        self.config_path.write_text('[source.skills]\npath = "archive/registered"\n')
        stdout, stderr = self.run_cli(
            "skill", "add", "./deprecated/input/nested/external-one", "--dry-run"
        )
        self.assertIn("external-one", stdout)
        self.assertEqual(stderr.count("Warning:"), 1, stderr)
        self.assertIn("deprecated", stderr)

    def test_archived_directory_link_cannot_escape_its_source(self):
        external = self.root / "outside-source"
        self.write_skill(external)
        alias = self.root / "local-source/archive/alias"
        alias.parent.mkdir()
        if os.name == "nt":
            files_links_module.create_windows_junction(alias, external)
        else:
            alias.symlink_to(external, target_is_directory=True)
        for value in ("local-source:archive/alias", "./local-source/archive/alias"):
            _, error = self.run_cli("skill", "add", value, "-p", "target", expected=1)
            self.assertIn("outside source", error)
            self.assertFalse((self.root / "target").exists())

    def test_profile_summary_lists_declared_sources_without_scanning(self):
        (self.config_path.parent / "profiles/content/config.toml").write_text(
            'description="Content"\n[skill.not-yet-mounted]\n', encoding="utf-8"
        )
        with mock.patch.object(workspace_skills_module.os, "walk", side_effect=AssertionError("scanned skills")):
            output, stderr = self.run_cli("config", "ls", "--profiles")
        self.assertEqual(output.strip(), "content	Content	not-yet-mounted")
        self.assertEqual(stderr, "")

    def test_profile_reports_all_invalid_references_before_writes(self):
        self.append_remote_source("acme/not-synced")
        self.write_skill(self.root / "skills/deprecated/old")
        config = self.root / ".agents/config/hagency/profiles/content/config.toml"
        config.write_text(
            'name = "content"\n[skill.workbench]\n'
            'include = ["local-one", "skills/deprecated/old", "missing"]\n'
            'exclude = ["../escape"]\n[skill.gone]\ninclude = ["former"]\n'
            '[skill."acme/not-synced"]\n',
            encoding="utf-8",
        )
        for args in (
            ("config", "show", "-P", "content"),
            ("config", "apply", "-P", "content", "-d", "target", "-cp"),
            ("config", "apply", "-P", "content", "-d", "target", "--dry-run"),
        ):
            stdout, stderr = self.run_cli(
                *args, expected=1 if args[1] == "apply" else 0
            )
            for issue in (
                "profile content",
                "deprecated skill",
                "'missing'",
                "'../escape'",
                "unknown source: gone",
                "'former'",
                "hgc source sync acme/not-synced",
            ):
                self.assertIn(issue, stderr)
            if args[1] == "show":
                self.assertEqual(tomllib.loads(stdout)["skill"], self.read_profile()["skill"])
            self.assertFalse((self.root / "target").exists())
    def test_profile_explicit_archive_is_applicable_with_warning(self):
        self.write_skill(self.root / "skills/deprecated/old")
        self.run_cli("config", "init", "-P", "old")
        (self.config_path.parent / "profiles/old/config.toml").write_text('[skill.workbench]\ninclude=["skills/deprecated/old"]\n')
        for args in (
            ("skill", "list", "-P", "old"),
            ("config", "apply", "-P", "old", "-cp", "-p", "installed"),
        ):
            _, stderr = self.run_cli(*args)
            self.assertIn("deprecated skill workbench:skills/deprecated/old", stderr)
        self.assertTrue((self.root / "installed/old/SKILL.md").is_file())
    def test_source_inspection_is_offline_and_isolates_invalid_entries(self):
        with self.config_path.open("a", encoding="utf-8") as handle:
            handle.write(
                '\n[source.bad]\npath = 1\n[source.empty]\npath = "empty"\n'
                '[source.missing]\npath = "missing"\n[source.file]\npath = "file"\n'
                '[source.old]\npath = "old"\n[source.marked]\npath = "ARCHIVED/root"\n'
            )
        self.append_remote_source("acme/not-synced")
        (self.root / "empty").mkdir()
        (self.root / "file").touch()
        self.write_skill(self.root / "old/deprecated/example")
        self.write_skill(self.root / "ARCHIVED/root/example")
        self.write_skill(self.root / "local-source/archive/retired")
        with mock.patch(
            "subprocess.Popen", side_effect=AssertionError("must stay offline")
        ):
            stdout, stderr = self.run_cli("source", "list")
            for reason in (
                "invalid source bad",
                "missing local source missing",
                "is not a directory",
                "contains no SKILL.md",
                "deprecated source marked",
                "contains only archived",
                "hgc source sync acme/not-synced",
            ):
                self.assertIn(reason, stderr)
            self.assertNotIn("local-source", stderr)
            self.assertIn("local-source", stdout)
            self.assertNotIn("bad\t", stdout)
            self.assertEqual(self.run_cli("source", "show", "local-source")[1], "")
            _, stderr = self.run_cli("source", "show", "bad", expected=1)
            self.assertIn("source bad path must be a string", stderr)

    def test_diagnostic_colors_follow_stderr_and_no_color(self):
        class Terminal(io.StringIO):
            def isatty(self):
                return True

        self.append_remote_source("acme/not-synced")
        with mock.patch.dict(os.environ), contextlib.chdir(self.root):
            os.environ.pop("NO_COLOR", None)
            for stream, mute in (
                (Terminal(), False),
                (io.StringIO(), False),
                (Terminal(), True),
            ):
                if mute:
                    os.environ["NO_COLOR"] = ""
                with (
                    contextlib.redirect_stdout(io.StringIO()),
                    contextlib.redirect_stderr(stream),
                ):
                    for args, code in (
                        (["source", "show", "acme/not-synced"], 0),
                        (["source", "show", "unknown"], 1),
                        (["--bad-option"], 2),
                    ):
                        with self.assertRaises(SystemExit) as exit_:
                            cli.main(args)
                        self.assertEqual(exit_.exception.code, code)
                output = stream.getvalue()
                self.assertIn("Warning:", output)
                self.assertIn("Error:", output)
                self.assertIn("Usage:", output)
                if stream.isatty() and not mute:
                    self.assertIn("\x1b[33mWarning:", output)
                    self.assertIn("\x1b[31mError: No such option", output)
                    self.assertIn("\x1b[31mError: unknown source", output)
                else:
                    self.assertNotIn("\x1b", output)

    def test_skill_list_default_skips_missing_sources_with_warning(self) -> None:
        self.append_remote_source("acme/ExamplePack")

        stdout, stderr = self.run_cli("skill", "list")

        self.assertIn("workbench:skills/local-one", stdout)
        self.assertIn("local-source:nested/external-one", stdout)
        self.assertIn("Warning: skipping missing source acme/ExamplePack:", stderr)

    def test_skill_list_rejects_unknown_missing_source_and_unknown_profile(
        self,
    ) -> None:
        _stdout, stderr = self.run_cli("skill", "list", "-S", "missing", expected=1)
        self.assertIn("unknown source: missing", stderr)

        self.append_remote_source("acme/ExamplePack")
        _stdout, stderr = self.run_cli(
            "skill", "list", "-S", "acme/ExamplePack", expected=1
        )
        self.assertIn("source path does not exist:", stderr)
        self.assertIn("run: hgc source sync acme/ExamplePack", stderr)

        _stdout, stderr = self.run_cli("skill", "list", "-P", "missing", expected=1)
        self.assertIn("unknown profile:", stderr)

    def test_legacy_sources_schema_is_rejected(self) -> None:
        self.config_path.write_text(
            textwrap.dedent(
                """
                [[sources]]
                name = "old"
                path = "old"
                """
            ).lstrip(),
            encoding="utf-8",
        )

        _stdout, stderr = self.run_cli("source", "list", expected=1)
        self.assertIn("unknown config fields", stderr)

    def test_legacy_skills_schema_is_rejected(self) -> None:
        profile_path = self.root / ".agents/config/hagency/profiles" / "content" / "config.toml"
        profile_path.write_text(
            textwrap.dedent(
                """
                name = "content"

                [[skills]]
                source = "local-source"
                """
            ).lstrip(),
            encoding="utf-8",
        )

        _stdout, stderr = self.run_cli(
            "config", "apply", "-P", "content", "-d", str(self.root / "target"), expected=1
        )
        self.assertIn("unknown config fields", stderr)

    def test_profile_skill_subcommand_is_not_registered(self) -> None:
        _stdout, stderr = self.run_cli("profile", "skill", expected=2)
        self.assertIn("No such command 'profile'", stderr)


if __name__ == "__main__":
    unittest.main()

from __future__ import annotations

import contextlib
import os
import socket
import subprocess
import sys
import tempfile
import threading
import unittest
from tests.support import IsolatedConfig
from concurrent.futures import ThreadPoolExecutor
from dataclasses import replace
from pathlib import Path
from unittest import mock
from urllib.parse import urlsplit

from typer.main import get_command
from typer.testing import CliRunner

from hagency_cli import cli
from hagency_cli.commands import completion
from hagency_cli.files.cleanup import removal
from hagency_cli.files.cleanup.models import PurgeRequest
from hagency_cli.files.cleanup.operations import purge_space
from hagency_cli.files.purge import roots
from hagency_cli.files.sync.config import build_temporary_sftp_config
from hagency_cli.files.sync.models import FileSyncError, SyncDirection
from hagency_cli.files.sync.operations import sync_workspace_files
from hagency_cli.files.sync.sftp import SFTPRemote
from hagency_cli.workspace import git, git_transfer
from hagency_cli.workspace.catalog import source_health_warning
from hagency_cli.workspace.config import write_toml
from hagency_cli.workspace.errors import SourceBatchError, WorkspaceError
from hagency_cli.workspace.operations.skills import add_skills
from hagency_cli.workspace.operations.sources import sync_sources_with_progress
from hagency_cli.workspace.selections import inspect_skill_selections
from hagency_cli.workspace.skills import SkillScan
from hagency_cli.workspace.sources import Remote, Source, validate_git_url

if __package__:
    from .support import LocalSFTPRemote
else:
    from support import LocalSFTPRemote


class ReviewFollowupTests(IsolatedConfig, unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)

    def connection_config(self, **changes):
        return replace(
            build_temporary_sftp_config(self.root, "host:/srv"),
            ssh_config_path=self.root / "missing-ssh-config",
            **changes,
        )

    @unittest.skipIf(os.name == "nt", "Windows cannot remove the working directory")
    def test_purge_reports_a_vanished_working_directory_without_traceback(self):
        cwd = self.root / "vanished"
        cwd.mkdir()
        with contextlib.chdir(cwd):
            cwd.rmdir()
            result = CliRunner().invoke(cli.app, ["file", "purge", "."])
        self.assertEqual(result.exit_code, 1)
        self.assertIsInstance(result.exception, SystemExit)
        self.assertIn("Error:", result.stderr)

    def test_purge_reports_inaccessible_home_during_root_resolution(self):
        with mock.patch(
            "hagency_cli.files.purge.roots.Path.resolve",
            side_effect=PermissionError("home is inaccessible"),
        ):
            result = CliRunner().invoke(cli.app, ["file", "purge", "--paths"])
        self.assertEqual(result.exit_code, 1)
        self.assertIsInstance(result.exception, SystemExit)
        self.assertIn("home is inaccessible", result.stderr)

    def test_explicit_ssh_agents_do_not_modify_process_environment(self):
        rendezvous = threading.Barrier(2)
        observed = []
        clients = []
        agents = {"agent-a": mock.Mock(), "agent-b": mock.Mock()}

        def make_client():
            client = mock.Mock()

            def connect(**_kwargs):
                rendezvous.wait(timeout=5)
                observed.append(os.environ.get("SSH_AUTH_SOCK"))
                rendezvous.wait(timeout=5)

            client.connect.side_effect = connect
            clients.append(client)
            return client

        def connect(agent):
            with SFTPRemote(self.connection_config(agent=agent)):
                pass

        with (
            mock.patch.dict(os.environ, {"SSH_AUTH_SOCK": "original"}),
            mock.patch("paramiko.SSHClient", side_effect=make_client),
            mock.patch(
                "hagency_cli.files.sync.sftp._connect_agent",
                side_effect=lambda path, timeout: agents[path],
                create=True,
            ),
            ThreadPoolExecutor(max_workers=2) as executor,
        ):
            list(executor.map(connect, agents))
            self.assertEqual(os.environ["SSH_AUTH_SOCK"], "original")
        self.assertEqual(observed, ["original", "original"])
        self.assertCountEqual([client._agent for client in clients], agents.values())
        for client in clients:
            client.close.assert_called_once()

    def test_failed_sftp_connect_closes_the_client(self):
        client = mock.Mock()
        client.connect.side_effect = OSError("connection refused")
        with mock.patch("paramiko.SSHClient", return_value=client):
            with self.assertRaisesRegex(FileSyncError, "connection refused"):
                with SFTPRemote(self.connection_config()):
                    self.fail("connection should fail")
        client.close.assert_called_once()

    def test_git_timeout_becomes_a_business_error(self):
        with self.assertRaisesRegex(WorkspaceError, "timed out"):
            git.run([sys.executable, "-c", "import time; time.sleep(60)"], timeout=0.05)

    def test_local_shallow_lock_is_verified_without_an_extra_git_process(self):
        command = ["git", "fetch", "--depth", "1", "origin"]
        directory = self.root / ".git"
        directory.mkdir()
        lock = directory / "shallow.lock"
        for path in (lock, self.root / "elsewhere/shallow.lock"):
            message = f"fatal: Unable to create '{path.as_posix()}': File exists."
            with (
                mock.patch.object(
                    git_transfer,
                    "run_transfer",
                    return_value=subprocess.CompletedProcess(command, 128, "", message),
                ),
                mock.patch(
                    "subprocess.run", side_effect=AssertionError("unexpected Git probe")
                ),
                self.assertRaises(
                    WorkspaceError if path == lock else subprocess.CalledProcessError
                ),
            ):
                git.run(command, cwd=self.root)

    def test_transfer_timeout_stops_a_helper_that_ignores_the_interrupt(self):
        script = self.root / "stubborn.py"
        with socket.socket() as listener, contextlib.ExitStack() as stack:
            listener.bind(("127.0.0.1", 0))
            listener.listen()
            listener.settimeout(10)
            script.write_text(
                "import signal, socket, subprocess, sys\n"
                "signal.signal(signal.SIGINT, signal.SIG_IGN)\n"
                "if len(sys.argv) == 1:\n"
                "    subprocess.run([sys.executable, __file__, 'helper'])\n"
                "else:\n"
                f"    with socket.create_connection({listener.getsockname()!r}, timeout=30) as s:\n"
                "        s.sendall(b'R')\n"
                "        s.recv(1)\n",
                encoding="utf-8",
            )
            connection = None

            def expire_after_helper_starts(child, timeout):
                nonlocal connection
                connection = stack.enter_context(listener.accept()[0])
                connection.settimeout(3)
                self.assertEqual(connection.recv(1), b"R")
                return child.communicate(timeout=0)

            with (
                mock.patch.object(git_transfer, "_communicate", expire_after_helper_starts),
                mock.patch.object(git_transfer, "GRACE_SECONDS", 0.2),
                self.assertRaises(subprocess.TimeoutExpired),
            ):
                git_transfer.run_transfer([sys.executable, str(script)], cwd=self.root, timeout=10)
            with contextlib.suppress(ConnectionResetError):
                self.assertEqual(connection.recv(1), b"", "helper survived forced stop")

    def test_source_timeout_is_reported_and_next_source_is_processed(self):
        sources = [
            Source("slow", self.root / "slow", Remote("origin", "unused", "main")),
            Source("local", self.root, None),
        ]
        events = []
        with (
            mock.patch(
                "hagency_cli.workspace.git_transfer.run_transfer",
                side_effect=subprocess.TimeoutExpired(["git", "clone"], 300),
            ),
            self.assertRaises(SourceBatchError) as error,
        ):
            sync_sources_with_progress(
                list(enumerate(sources, 1)),
                total=2,
                dry_run=False,
                depth=None,
                progress=events.append,
            )
        self.assertEqual(error.exception.failed, ("slow",))
        self.assertTrue(any("timed out" in event.message for event in events))
        self.assertTrue(any("[2/2] local" in event.message for event in events))

    def test_skill_acquisition_timeout_without_checkout_restores_registry(self):
        config = self.root / ".agents/config/hagency/config.toml"
        write_toml(config, {"defaults": {"checkout_dir": "checkouts", "depth": 1}})
        before = config.read_bytes()
        destination = self.root / "installed"
        with (
            mock.patch(
                "hagency_cli.workspace.git_transfer.run_transfer",
                side_effect=subprocess.TimeoutExpired(["git", "clone"], 300),
            ),
            self.assertRaisesRegex(
                WorkspaceError, "timed out.*registration.*rolled back"
            ),
        ):
            add_skills(
                skill="owner/repository",
                cwd=self.root,
                root_value=str(self.root),
                skills_path=str(destination),
                all_skills=True,
            )
        self.assertEqual(config.read_bytes(), before)
        self.assertFalse(destination.exists())

    def test_service_config_completion_offers_files_and_directories(self):
        (self.root / "proxy.toml").write_text("")
        (self.root / "profiles").mkdir()
        command = get_command(cli.app).commands["service"].commands["model-proxy"]
        for action in ("start", "stop", "restart"):
            with self.subTest(action=action), contextlib.chdir(self.root):
                parameter = next(
                    p for p in command.commands[action].params if p.name == "config"
                )
                items = parameter.shell_complete(None, "pr")
                self.assertCountEqual(
                    [item.value for item in items], ["proxy.toml", "profiles" + os.sep]
                )

    def test_name_completion_never_loads_the_skill_catalog(self):
        command = get_command(cli.app).commands["source"].commands["show"]
        ctx = command.make_context(
            "show", ["--root", str(self.root)], resilient_parsing=True
        )
        (self.root / ".agents/config/hagency").mkdir(parents=True)
        (self.root / ".agents/config/hagency/config.toml").write_text(
            '[source.local]\npath = "local"\n', encoding="utf-8"
        )
        profile = self.root / ".agents/config/hagency/profiles" / "default"
        profile.mkdir(parents=True)
        (profile / "config.toml").touch()
        with mock.patch.object(completion, "discover_catalog") as load_skills:
            self.assertCountEqual(completion.complete_source(ctx, ""), [("local", "source"), (self.root.name, "source")])
            (self.root / ".agents/config/hagency/config.toml").write_text("tool = false\n")
            self.assertEqual(
                completion.complete_profile(ctx, ""), [("default", "profile")]
            )
        load_skills.assert_not_called()

    def test_completion_option_at_end_does_not_index_past_words(self):
        for words in ("", "--root", "hgc skill add --root", "hgc --root '"):
            with (
                self.subTest(words=words),
                mock.patch.dict(os.environ, {"COMP_WORDS": words}),
            ):
                completion._raw_option_value("--root")
        with mock.patch.dict(os.environ, {"COMP_WORDS": "hgc --root './a b'"}):
            self.assertEqual(completion._raw_option_value("--root"), "./a b")

    def test_urlsplit_defers_port_validation_until_property_access(self):
        for port in ("bad", "99999"):
            url = f"https://github.com:{port}/owner/repo"
            parsed = urlsplit(url)
            with self.assertRaises(ValueError):
                _ = parsed.port
            with self.assertRaises(WorkspaceError):
                validate_git_url(url)

    def test_source_failure_is_printed_before_reanchor_tip(self):
        with mock.patch(
            "hagency_cli.commands.source.sync_selected_sources",
            side_effect=SourceBatchError(("demo",), ("demo",)),
        ):
            result = CliRunner().invoke(cli.app, ["source", "sync"])
        self.assertEqual(result.exit_code, 1)
        self.assertLess(result.stderr.index("Error:"), result.stderr.index("Tip:"))

    def test_toml_edit_preserves_unowned_content_and_rejects_stale_writes(self):
        from hagency_cli.workspace.config import read_toml_document, write_toml

        path = self.root / "round-trip.toml"
        path.write_text(
            '# retain this comment\n["other section"]\n"custom label" = [1, 2]\n\n[skill]\n',
            encoding="utf-8",
        )
        original, data = read_toml_document(path)
        data["skill"]["workspace"] = {}
        with mock.patch.dict(os.environ, {"XDG_STATE_HOME": str(self.root / "state")}):
            write_toml(path, data, original=original)
            written = path.read_text(encoding="utf-8")
            self.assertIn("# retain this comment", written)
            self.assertIn('"custom label" = [1, 2]', written)
            with self.assertRaisesRegex(WorkspaceError, "changed while editing"):
                write_toml(path, data, original=original)
            self.assertEqual(path.read_text(encoding="utf-8"), written)

    def test_toml_null_is_rejected_before_existing_config_changes(self):
        config = self.root / "config.toml"
        config.write_text("name = 'original'\n")
        with self.assertRaisesRegex(WorkspaceError, "cannot render TOML"):
            write_toml(config, {"skill": {"demo": {"include": [None]}}})
        self.assertEqual(config.read_text(), "name = 'original'\n")
        self.assertFalse((self.root / ".config.toml.tmp").exists())

    def test_discovery_resolves_markers_without_resolving_each_plain_directory(self):
        for index in range(24):
            (self.root / str(index) / "nested").mkdir(parents=True)
        (self.root / "0/SKILL.md").write_text("demo")
        source = Source("fixture", self.root, None)
        with mock.patch.object(
            Path, "resolve", autospec=True, side_effect=Path.resolve
        ) as resolve:
            self.assertEqual(SkillScan(source).active, [self.root / "0"])
        self.assertLess(resolve.call_count, 5)

    def test_source_health_stops_at_first_active_skill(self):
        (self.root / "SKILL.md").write_text("demo")

        def walk(root):
            yield str(root), [], ["SKILL.md"]
            self.fail("scanned past an active skill")

        with mock.patch("hagency_cli.workspace.skills.os.walk", walk):
            self.assertIsNone(source_health_warning(Source("fixture", self.root, None)))

    def test_empty_profile_include_retains_existing_all_skills_semantics(self):
        skill = self.root / "demo"
        skill.mkdir()
        (skill / "SKILL.md").write_text("fixture")
        source = Source("fixture", self.root, None)
        for include in ([], ["*"]):
            with self.subTest(include=include):
                result = inspect_skill_selections(
                    "demo",
                    {"skill": {"fixture": {"include": include}}},
                    {"fixture": SkillScan(source)},
                )
                self.assertEqual(result.problems, [])
                self.assertEqual([link.target for link in result.links], [skill])

    def test_vanishing_root_component_becomes_a_reported_issue(self):
        with mock.patch.object(
            roots,
            "_has_link_or_reparse_component",
            side_effect=FileNotFoundError("vanished"),
        ):
            report = purge_space(
                PurgeRequest(paths=(self.root,)),
                ui=mock.Mock(is_interactive=lambda: False),
            )
        self.assertEqual(report.exit_code, 1)
        self.assertEqual(report.issues[0].code, "invalid_root")
        self.assertIn("vanished", report.issues[0].message)

    @unittest.skipIf(os.name == "nt", "requires local symlink privileges")
    def test_sftp_preserves_external_symlinks_without_accessing_their_targets(self):
        outside = self.root / "outside"
        outside.mkdir()
        sentinel = outside / "secret"
        sentinel.write_bytes(b"must remain unchanged")
        for direction in (SyncDirection.LOCAL_TO_REMOTE, SyncDirection.REMOTE_TO_LOCAL):
            with self.subTest(direction=direction):
                project = self.root / (direction.value + "-local")
                store = self.root / (direction.value + "-remote")
                project.mkdir()
                store.mkdir()
                source, destination = (
                    (project, store)
                    if direction is SyncDirection.LOCAL_TO_REMOTE
                    else (store, project)
                )
                (source / "external").symlink_to(outside, target_is_directory=True)
                (source / "dangling").symlink_to("../nonexistent")
                report = sync_workspace_files(
                    project,
                    direction,
                    remote_endpoint="host:/",
                    remote_factory=lambda config: LocalSFTPRemote(config, store),
                )
                self.assertEqual(os.readlink(destination / "external"), str(outside))
                self.assertEqual(
                    os.readlink(destination / "dangling"), "../nonexistent"
                )
                self.assertFalse(
                    any("secret" in action.path.parts for action in report.actions)
                )
                self.assertEqual(sentinel.read_bytes(), b"must remain unchanged")

    @unittest.skipUnless(
        os.rmdir in os.supports_dir_fd, "requires POSIX fd-based removal"
    )
    def test_final_purge_rmdir_preserves_recreated_original_paths(
        self,
    ):
        outside = self.root / "outside"
        outside.mkdir()
        (outside / "sentinel").write_text("protected")
        real_rmdir = os.rmdir
        for replacement in ("symlink", "nonempty", "empty"):
            project = self.root / replacement
            project.mkdir()
            (project / "package.json").write_text("{}")
            artifact = project / "node_modules"
            artifact.mkdir()
            (artifact / "old").write_text("rebuildable")
            swapped = []

            def replace_at_final_rmdir(name, *, dir_fd=None):
                if dir_fd is not None and (
                    name == "node_modules" or str(name).startswith(".hagency-cleanup-")
                ):
                    if artifact.exists():
                        artifact.rename(project / "original-empty")
                    if replacement == "symlink":
                        artifact.symlink_to(outside, target_is_directory=True)
                    else:
                        artifact.mkdir()
                        if replacement == "nonempty":
                            (artifact / "new").write_text("protected")
                    swapped.append(name)
                return real_rmdir(name, dir_fd=dir_fd)

            ui = mock.Mock()
            ui.is_interactive.return_value = True
            ui.select.side_effect = lambda choices: tuple(
                choice.id for choice in choices
            )
            ui.confirm_exact.return_value = True
            with (
                self.subTest(replacement=replacement),
                mock.patch.object(
                    removal.os, "rmdir", side_effect=replace_at_final_rmdir
                ) as patched,
                mock.patch.object(
                    os, "supports_dir_fd", os.supports_dir_fd | {patched}
                ),
            ):
                report = purge_space(PurgeRequest(paths=(project,)), ui=ui)
                self.assertEqual(len(swapped), 1)
                self.assertEqual(report.exit_code, 0)
                self.assertTrue(artifact.exists())
                self.assertEqual((outside / "sentinel").read_text(), "protected")
                if replacement == "nonempty":
                    self.assertEqual((artifact / "new").read_text(), "protected")

    def test_purge_keyboard_interrupt_at_selection_or_confirmation_exits_130(self):
        project = self.root / "project"
        project.mkdir()
        (project / "package.json").write_text("{}")
        artifact = project / "node_modules"
        artifact.mkdir()
        (artifact / "payload").write_text("preserved")
        for stage in ("select", "confirm_exact"):
            with self.subTest(stage=stage):
                ui = mock.Mock()
                ui.is_interactive.return_value = True
                ui.select.side_effect = lambda choices: tuple(
                    choice.id for choice in choices
                )
                getattr(ui, stage).side_effect = KeyboardInterrupt
                with mock.patch(
                    "hagency_cli.commands.cleanup_ui.QuestionaryCleanupUI",
                    return_value=ui,
                ):
                    result = CliRunner().invoke(
                        cli.app, ["file", "purge", str(project)]
                    )
                self.assertEqual(result.exit_code, 130)
                self.assertEqual((artifact / "payload").read_text(), "preserved")

    @unittest.skipUnless(
        os.rename in os.supports_dir_fd, "requires POSIX fd-based removal"
    )
    def test_purge_quarantine_rechecks_identity_and_reports_retained_data(self):
        real_rename, real_rmdir = os.rename, os.rmdir
        for stage in ("rename", "rmdir"):
            project = self.root / stage
            project.mkdir()
            (project / "package.json").write_text("{}")
            artifact = project / "node_modules"
            artifact.mkdir()
            (artifact / "old").write_text("rebuildable")
            quarantine_paths = []

            def replace_before_claim(source, destination, **kwargs):
                if source == "node_modules":
                    real_rename(artifact, project / "original-empty")
                    artifact.mkdir()
                    (artifact / "new").write_text("retained")
                    quarantine_paths.append(project / destination)
                return real_rename(source, destination, **kwargs)

            def fail_final_removal(name, *, dir_fd=None):
                if str(name).startswith(".hagency-cleanup-"):
                    quarantine_paths.append(project / name)
                    (project / name / "new").write_text("retained")
                    raise PermissionError("injected final removal failure")
                return real_rmdir(name, dir_fd=dir_fd)

            ui = mock.Mock()
            ui.is_interactive.return_value = True
            ui.select.side_effect = lambda choices: tuple(
                choice.id for choice in choices
            )
            ui.confirm_exact.return_value = True
            with self.subTest(stage=stage), contextlib.ExitStack() as stack:
                patched = stack.enter_context(
                    mock.patch.object(
                        removal.os,
                        stage,
                        side_effect=replace_before_claim
                        if stage == "rename"
                        else fail_final_removal,
                    )
                )
                stack.enter_context(
                    mock.patch.object(
                        os, "supports_dir_fd", os.supports_dir_fd | {patched}
                    )
                )
                report = purge_space(PurgeRequest(paths=(project,)), ui=ui)
                self.assertEqual(report.exit_code, 1)
                self.assertEqual(len(quarantine_paths), 1)
                self.assertEqual((quarantine_paths[0] / "new").read_text(), "retained")
                self.assertIn(str(quarantine_paths[0]), report.results[0].message)
                if stage == "rename":
                    self.assertIn("identity changed", report.results[0].message)


if __name__ == "__main__":
    unittest.main()

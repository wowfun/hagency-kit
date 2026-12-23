from __future__ import annotations

import contextlib
import io
import shlex
import subprocess
import tempfile
import unittest
from tests.support import IsolatedConfig
from pathlib import Path
from unittest import mock

from typer.testing import CliRunner

from hagency_cli import cli
from hagency_cli.commands import skill_ui
from hagency_cli.commands.shared import CommandGroup
from hagency_cli.workspace import sources
from hagency_cli.workspace.config import read_toml, write_toml
from hagency_cli.workspace.errors import SourceNotReadyError, WorkspaceError
from hagency_cli.workspace.operations import skills as operations
from hagency_cli.workspace.operations import sources as source_operations
from hagency_cli.workspace.source_inputs import classify_skill_input
from hagency_cli.workspace.sources import Source, remote_identity, resolve_sources


class FakeSelectionUI:
    def __init__(self, *, interactive=True, selected=None, conflict=None):
        self.interactive = interactive
        self.selected = selected
        self.conflict = conflict
        self.offered = ()
        self.conflicts = []

    def is_interactive(self):
        return self.interactive

    def choose_skills(self, candidates):
        self.offered = candidates
        return self.selected

    def select(self, name, candidates):
        self.conflicts.append((name, candidates))
        return self.conflict


class SkillAddTests(IsolatedConfig, unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.base = Path(self.tmp.name)
        self.root = self.base / "workbench"
        self.cwd = self.base / "consumer"
        self.root.mkdir()
        self.cwd.mkdir()
        self.config = self.root / ".agents/config/hagency/config.toml"
        self.registry = {
            "defaults": {"checkout_dir": "checkouts", "depth": 1},
            "source": {},
        }
        self.save()

    def save(self):
        write_toml(self.config, self.registry)

    def skill(self, root, name, content="initial"):
        path = root / name
        path.mkdir(parents=True, exist_ok=True)
        (path / "SKILL.md").write_text(
            f"---\nname: {path.name}\ndescription: fixture\n---\n{content}\n",
            encoding="utf-8",
        )
        return path

    def git(self, root, *args):
        return subprocess.run(
            ["git", "-C", str(root), *args], check=True, capture_output=True, text=True
        ).stdout.strip()

    def origin(self, name="repo", names=("one",)):
        root = self.base / "acme" / name
        root.mkdir(parents=True)
        self.git(root, "init", "-b", "main")
        self.git(root, "config", "user.name", "Fixture")
        self.git(root, "config", "user.email", "fixture@example.invalid")
        for skill in names:
            self.skill(root, skill)
        self.git(root, "add", ".")
        self.git(root, "commit", "-m", "initial")
        return root

    def add(self, value, **kwargs):
        return operations.add_skills(
            skill=value, root_value=str(self.root), cwd=self.cwd, **kwargs
        )

    def run_cli(self, *args, expected=0, env=None):
        with contextlib.chdir(self.cwd):
            result = CliRunner().invoke(
                cli.app, list(args), prog_name="hgc", catch_exceptions=False, env=env
            )
        self.assertEqual(result.exit_code, expected, result.stderr)
        return result

    def test_add_aliases_install_into_explicit_destination(self):
        source = self.base / "local-skills"
        skill = self.skill(source, "one")
        self.registry["source"]["local"] = {"path": str(source)}
        self.save()

        for command in CommandGroup.command_names("skill", "add"):
            with self.subTest(command=command):
                destination = self.cwd / command
                self.run_cli(
                    "skill",
                    command,
                    "local:one",
                    "--path",
                    str(destination),
                    "--root",
                    str(self.root),
                )
                self.assertEqual((destination / "one").resolve(), skill.resolve())

    def test_url_registers_clones_and_links_then_reuses_without_update(self):
        origin = self.origin()
        report = self.add(origin.as_uri())
        self.assertTrue(report.registered)
        checkout = self.root / "checkouts/acme/repo"
        installed = self.cwd / ".agents" / "skills" / "one"
        self.assertEqual(installed.resolve(), checkout / "one")
        self.assertEqual(
            self.git(checkout, "remote", "get-url", "origin"), origin.as_uri()
        )
        self.skill(origin, "one", "updated")
        self.git(origin, "add", ".")
        self.git(origin, "commit", "-m", "upstream update")
        before = self.config.read_bytes()
        with mock.patch.object(
            source_operations,
            "sync_source",
            side_effect=AssertionError("must not update"),
        ):
            second = self.add(origin.as_uri())
        self.assertFalse(second.registered)
        self.assertEqual(self.config.read_bytes(), before)
        self.assertIn("initial", (installed / "SKILL.md").read_text())
        self.run_cli("source", "sync", "acme/repo", "-r", str(self.root))
        self.assertIn("updated", (installed / "SKILL.md").read_text())

    def test_source_add_sync_accepts_a_local_git_address_with_spaces(self):
        self.origin(name="local repo")
        self.run_cli(
            "source",
            "add",
            "local/on-disk",
            "--url",
            "../acme/local repo",
            "--sync",
            "-r",
            str(self.root),
        )
        self.assertTrue((self.root / "checkouts/local/on-disk/one/SKILL.md").is_file())
        self.run_cli("source", "sync", "local/on-disk", "-r", str(self.root))

    def test_registered_missing_source_and_exact_selector_are_obtained(self):
        origin = self.origin(names=("one", "two"))
        self.registry["source"]["acme/repo"] = {"remote": {"url": origin.as_uri()}}
        self.save()
        report = self.add("acme/repo:two")
        self.assertFalse(report.registered)
        self.assertEqual([c.name for c in report.selected], ["two"])
        self.assertTrue((self.root / "checkouts/acme/repo/.git").is_dir())

    def test_github_shorthand_reuses_unique_normalized_url_without_network(self):
        local = self.base / "acme/repo"
        self.skill(local, "one")
        self.registry["source"]["acme/repo"] = {
            "path": str(local),
            "remote": {"url": "https://github.com/acme/repo/"},
        }
        self.save()
        with mock.patch.object(
            source_operations, "sync_source", side_effect=AssertionError("network")
        ):
            result = self.add("https://github.com/acme/repo.git")
            for value in ("acme/repo", "acme/repo:one", "one"):
                with self.subTest(value=value):
                    self.assertFalse(
                        self.add(value, source_name="acme/repo").registered
                    )
                    with self.assertRaisesRegex(
                        WorkspaceError, "does not match the selected source"
                    ):
                        self.add(value, source_name="another/repo")
        self.assertEqual(result.source.name, "acme/repo")
        self.assertFalse(result.registered)
        self.assertEqual(set(read_toml(self.config)["source"]), {"acme/repo"})
        self.assertEqual(
            remote_identity("git@github.com:a/b.git/"), "git@github.com:a/b"
        )
        self.assertNotEqual(
            remote_identity("https://github.com/a/b"),
            remote_identity("git@github.com:a/b"),
        )
        self.assertNotEqual(
            remote_identity("https://other.invalid/a/b.git"),
            remote_identity("https://other.invalid/a/b"),
        )

    def test_input_precedence_and_cross_platform_paths(self):
        names = {n: Source(n, self.root, None) for n in ("acme/repo", "x", "C")}
        cases = {
            "acme/repo": "source",
            "acme/repo:nested/one": "selector",
            "x:one": "selector",
            "C:/work/repo": "path",
            r"C:\work\repo": "path",
            r"\\server\share\repo": "path",
            "../repo": "path",
            "./repo": "path",
            "~/repo": "path",
            "/tmp/repo": "path",
            "acme/new": "url",
            "one": "name",
            "git@github.com:acme/new.git": "url",
        }
        for value, kind in cases.items():
            with self.subTest(value=value):
                self.assertEqual(classify_skill_input(value, names).kind, kind)

    def test_relative_local_input_registers_absolute_path_and_links(self):
        source = self.base / "local"
        skill = self.skill(source, "one")
        report = self.add("../local")
        self.assertTrue(report.registered)
        self.assertEqual(read_toml(self.config)["source"]["local"]["path"], str(source))
        self.assertEqual((self.cwd / ".agents/skills/one").resolve(), skill)

    def test_local_subtree_uses_most_specific_source_and_limits_discovery(self):
        outer = self.base / "catalog"
        inner = outer / "nested"
        target = self.skill(inner, "one")
        self.skill(outer, "other")
        self.registry["source"] = {
            "outer": {"path": str(outer)},
            "inner": {"path": str(inner)},
        }
        self.save()
        result = self.add(str(inner))
        self.assertEqual(result.source.name, "inner")
        self.assertEqual([s.target for s in result.selected], [target])
        self.assertFalse((self.cwd / ".agents/skills/other").exists())
        before = self.config.read_bytes()
        with self.assertRaisesRegex(WorkspaceError, "outside the input directory"):
            self.add(str(inner), source_name="outer", selectors=("other",))
        self.assertEqual(self.config.read_bytes(), before)

    def test_workspace_local_input_uses_implicit_source(self):
        original = self.config.read_bytes()
        target = self.skill(self.root / "skills", "one")
        result = self.add(str(target))
        self.assertEqual(result.source.name, "workbench")
        self.assertFalse(result.registered)
        self.assertEqual(self.config.read_bytes(), original)

    def test_local_tie_requires_source_name(self):
        source = self.base / "local"
        self.skill(source, "one")
        self.registry["source"] = {
            "a": {"path": str(source)},
            "b": {"path": str(source)},
        }
        self.save()
        before = self.config.read_bytes()
        with self.assertRaisesRegex(WorkspaceError, "multiple sources contain"):
            self.add(str(source))
        self.assertEqual(self.config.read_bytes(), before)
        self.assertEqual(self.add(str(source), source_name="b").source.name, "b")

    def test_url_reuses_explicit_registered_id(self):
        url = "https://github.com/acme/repo.git"
        self.registry["source"] = {"repo": {"remote": {"url": url}}}
        self.save()
        result = self.add(url, dry_run=True)
        self.assertEqual(result.source.name, "repo")
        self.assertFalse(result.registered)

    def test_explicit_source_never_retargets_url_or_ref(self):
        source = self.base / "acme/repo"
        self.skill(source, "one")
        self.registry["source"] = {
            "acme/repo": {
                "path": str(source),
                "remote": {"url": "https://github.com/acme/repo", "ref": "main"},
            }
        }
        self.save()
        before = self.config.read_bytes()
        for value, kwargs in [
            ("https://other.invalid/acme/repo", {}),
            ("acme/repo", {"ref": "feature"}),
            (
                "https://github.com/acme/repo",
                {"source_name": "acme/repo", "ref": "feature"},
            ),
        ]:
            with (
                self.subTest(value=value, kwargs=kwargs),
                self.assertRaisesRegex(WorkspaceError, "never retargeted"),
            ):
                self.add(value, **kwargs)
        self.assertEqual(self.config.read_bytes(), before)

    def test_actual_checkout_ref_is_verified_without_switching(self):
        origin = self.origin()
        result = self.add(origin.as_uri(), ref="main")
        self.git(result.source.path, "checkout", "-b", "local-work")
        with self.assertRaisesRegex(SourceNotReadyError, "not checked out") as error:
            self.add(origin.as_uri(), ref="main")
        self.assertEqual(error.exception.sources, (result.source.name,))
        result_cli = self.run_cli(
            "skill",
            "add",
            origin.as_uri(),
            "--ref",
            "main",
            "-r",
            str(self.root),
            expected=1,
        )
        self.assertIn("run: hgc source sync acme/repo", result_cli.stderr)
        self.assertEqual(
            self.git(result.source.path, "branch", "--show-current"), "local-work"
        )

    def test_tag_ref_can_install_detached_checkout(self):
        origin = self.origin()
        self.git(origin, "tag", "v1")
        result = self.add(origin.as_uri(), ref="v1")
        self.assertEqual([c.name for c in result.selected], ["one"])
        self.assertEqual(
            self.git(result.source.path, "rev-parse", "HEAD"),
            self.git(origin, "rev-parse", "v1"),
        )

    def test_local_subdirectory_of_remote_checkout_accepts_matching_ref(self):
        origin = self.origin()
        first = self.add(origin.as_uri())
        before = self.config.read_bytes()
        with mock.patch.object(
            source_operations,
            "sync_source",
            side_effect=AssertionError("must not fetch"),
        ):
            report = self.add(str(first.source.path / "one"), ref="main")
        self.assertEqual(report.source, first.source)
        self.assertEqual([candidate.name for candidate in report.selected], ["one"])
        self.assertEqual(self.config.read_bytes(), before)
        with self.assertRaisesRegex(WorkspaceError, "never retargeted"):
            self.add(str(first.source.path / "one"), ref="other")
        local = self.base / "local-only"
        self.skill(local, "one")
        with self.assertRaisesRegex(WorkspaceError, "remote source"):
            self.add(str(local), ref="main")
        self.assertEqual(self.config.read_bytes(), before)

    def test_existing_checkout_dry_run_verifies_ref_without_fetch_or_writes(self):
        origin = self.origin()
        installed = self.add(origin.as_uri())
        before = self.config.read_bytes()
        head = (installed.source.path / ".git/HEAD").read_bytes()
        target = self.base / "dry-target"
        with mock.patch.object(
            source_operations,
            "sync_source",
            side_effect=AssertionError("must not fetch"),
        ):
            report = self.add(
                origin.as_uri(), ref="main", dry_run=True, skills_path=str(target)
            )
        self.assertFalse(report.provisional)
        self.assertEqual(len(report.selected), 1)
        self.assertFalse(target.exists())
        self.assertEqual(self.config.read_bytes(), before)
        self.assertEqual((installed.source.path / ".git/HEAD").read_bytes(), head)

    def test_checkout_override_is_persisted_for_new_source(self):
        origin = self.origin()
        result = self.add(origin.as_uri(), checkout_dir="alternate")
        expected = self.root / "alternate/acme/repo"
        self.assertEqual(result.source.path, expected)
        self.assertEqual(
            read_toml(self.config)["source"]["acme/repo"]["path"], str(expected)
        )
        resolved = resolve_sources(
            read_toml(self.config), repo_root=self.root, checkout_override=None
        )
        self.assertEqual(resolved["acme/repo"].path, expected)

    def test_defaults_and_existing_checkout_override_do_not_rewrite_registration(self):
        origin = self.origin()
        self.git(origin, "checkout", "-b", "stable")
        for revision in ("second", "third"):
            self.skill(origin, "one", revision)
            self.git(origin, "add", ".")
            self.git(origin, "commit", "-m", revision)
        self.registry["defaults"].update(remote_ref="stable", depth=2)
        self.save()
        first = self.add(origin.as_uri())
        self.assertEqual(
            self.git(first.source.path, "branch", "--show-current"), "stable"
        )
        self.assertEqual(
            self.git(first.source.path, "rev-list", "--count", "HEAD"), "2"
        )
        before = self.config.read_bytes()
        second = self.add(origin.as_uri(), checkout_dir="temporary-checkouts")
        self.assertFalse(second.registered)
        self.assertEqual(
            second.source.path, self.root / "temporary-checkouts/acme/repo"
        )
        self.assertTrue((second.source.path / ".git").is_dir())
        self.assertEqual(self.config.read_bytes(), before)
        normal = resolve_sources(
            read_toml(self.config), repo_root=self.root, checkout_override=None
        )
        self.assertEqual(normal["acme/repo"].path, first.source.path)

    def test_second_ref_cannot_claim_another_id_or_switch_checkout(self):
        origin = self.origin()
        self.git(origin, "branch", "feature")
        first = self.add(origin.as_uri(), ref="main")
        before = self.config.read_bytes()
        with mock.patch.object(
            source_operations,
            "sync_source",
            side_effect=AssertionError("no update"),
        ):
            with self.assertRaisesRegex(WorkspaceError, "never retargeted"):
                self.add(origin.as_uri(), ref="feature")
            with self.assertRaisesRegex(WorkspaceError, "already registered"):
                self.add(origin.as_uri(), source_name="acme/other", ref="feature")
        self.assertEqual(
            self.git(first.source.path, "branch", "--show-current"), "main"
        )
        self.assertEqual(self.config.read_bytes(), before)

    def test_missing_local_source_is_not_obtained_as_a_remote(self):
        self.registry["source"]["local"] = {"path": str(self.base / "absent")}
        self.save()
        with mock.patch.object(source_operations, "sync_source") as fetch:
            with self.assertRaisesRegex(WorkspaceError, "source path does not exist"):
                self.add("local")
        fetch.assert_not_called()
        self.assertFalse((self.cwd / ".agents").exists())

    def test_url_can_use_explicit_id_when_default_id_is_local(self):
        self.registry["source"]["repo"] = {"path": str(self.root)}
        self.save()
        result = self.add("acme/repo", source_name="acme/repo", dry_run=True)
        self.assertEqual(result.source.name, "acme/repo")
        self.registry["source"]["acme/repo"] = {"path": str(self.root)}
        self.save()
        # Exact registered names take precedence over shorthand; a URL cannot take over that ID.
        with self.assertRaisesRegex(WorkspaceError, "source already exists"):
            self.add("https://github.com/acme/repo", dry_run=True)
        result = self.add("https://github.com/acme/repo", source_name="other", dry_run=True)
        self.assertEqual(result.source.name, "other")

    def test_occupied_unregistered_checkout_fails_before_registration(self):
        occupied = self.root / "checkouts/acme/repo"
        self.skill(occupied, "unrelated")
        before = self.config.read_bytes()
        with (
            mock.patch.object(source_operations, "sync_source") as fetch,
            self.assertRaisesRegex(WorkspaceError, "occupied.*--checkout-dir"),
        ):
            self.add("acme/repo")
        fetch.assert_not_called()
        self.assertEqual(self.config.read_bytes(), before)
        self.assertFalse((self.cwd / ".agents").exists())
        self.assertTrue((occupied / "unrelated/SKILL.md").is_file())

    def test_invalid_options_paths_and_names_do_not_register(self):
        before = self.config.read_bytes()
        cases = [
            ("acme/repo", {"selectors": ("one",), "all_skills": True}),
            ("../missing", {}),
            ("acme/repo", {"source_name": ".git"}),
            ("acme/repo", {"source_name": "../escape"}),
            ("acme/repo", {"source_name": "a:b"}),
            ("acme/repo", {"source_name": "/absolute"}),
            ("acme/repo", {"ref": "--bad"}),
            ("https://github.com/acme/repo/tree/main/skills", {"all_skills": True}),
            ("https://github.com/acme/repo/tree/main/skills", {"ref": "other"}),
            ("https://[invalid/repo", {}),
            ("https://example.invalid:invalid/repo", {}),
            ("https://github.com/acme/repo\n", {"source_name": "safe"}),
            ("acme/repo", {"selectors": ("",)}),
            ("acme/repo", {"skills_path": "skills", "global_install": True}),
        ]
        for value, kwargs in cases:
            with (
                self.subTest(value=value, kwargs=kwargs),
                self.assertRaises(WorkspaceError),
            ):
                self.add(value, **kwargs)
            self.assertEqual(self.config.read_bytes(), before)
        self.assertFalse((self.root / "checkouts").exists())
        self.assertFalse((self.cwd / ".agents").exists())

    def test_invalid_config_is_rejected_before_registration_or_fetch(self):
        for content in (
            "defaults = 'invalid'\n",
            "source = []\n",
            "[source]\ninvalid = 'string'\n",
            "[source.invalid]\npath = 42\n",
            "[source.invalid]\nremote = 'string'\n",
            "[source.invalid.remote]\nurl = 42\n",
            "[defaults]\ncheckout_dir = false\n",
            "[defaults]\ncheckout_dir = 'checkouts'\ndepth = 0\n",
        ):
            with (
                self.subTest(content=content),
                mock.patch.object(source_operations, "sync_source") as fetch,
            ):
                self.config.write_text(content)
                result = self.run_cli(
                    "skill", "add", "acme/repo", "-r", str(self.root), expected=1
                )
                self.assertIn("Error:", result.stderr)
                self.assertEqual(self.config.read_text(), content)
                fetch.assert_not_called()

    def test_clone_failure_preserves_registration_and_partial_checkout(self):
        def failed(command, **kwargs):
            checkout = Path(command[-1])
            checkout.mkdir(parents=True)
            (checkout / "partial").write_text("keep")
            raise subprocess.CalledProcessError(128, ["git", "clone"])

        with (
            mock.patch.object(sources, "run_git_network", side_effect=failed),
            self.assertRaisesRegex(WorkspaceError, "retained"),
        ):
            self.add("acme/repo")
        self.assertIn("acme/repo", read_toml(self.config)["source"])
        self.assertEqual(
            (self.root / "checkouts/acme/repo/partial").read_text(), "keep"
        )
        self.assertFalse((self.cwd / ".agents").exists())

    def test_clone_failure_preserves_preexisting_registration(self):
        self.registry["source"]["acme/repo"] = {
            "remote": {"url": "https://github.com/acme/repo.git"}
        }
        self.save()
        before = self.config.read_bytes()
        with (
            mock.patch.object(
                sources, "run_git_network", side_effect=OSError("fetch failed")
            ),
            self.assertRaisesRegex(WorkspaceError, "fetch failed.*retained"),
        ):
            self.add("acme/repo")
        self.assertEqual(self.config.read_bytes(), before)

    def test_clone_failure_does_not_overwrite_intervening_registry_edit(self):
        def failed(*args, **kwargs):
            with self.config.open("a", encoding="utf-8") as handle:
                handle.write("\n# concurrent edit\n")
            raise OSError("fetch failed")

        with (
            mock.patch.object(sources, "run_git_network", side_effect=failed),
            self.assertRaisesRegex(
                WorkspaceError, "fetch failed.*could not be rolled back.*changed"
            ),
        ):
            self.add("acme/repo")
        self.assertIn("# concurrent edit", self.config.read_text(encoding="utf-8"))
        self.assertIn("acme/repo", read_toml(self.config)["source"])

    def test_non_tty_multiskill_requires_selection_and_retains_source(self):
        source = self.base / "local"
        self.skill(source, "one")
        self.skill(source, "two")
        with self.assertRaisesRegex(WorkspaceError, "--skill.*--all"):
            self.add(str(source), ui=FakeSelectionUI(interactive=False))
        self.assertIn("local", read_toml(self.config)["source"])
        self.assertFalse((self.cwd / ".agents").exists())
        result = self.add("local", selectors=("one", "two"))
        self.assertEqual({s.name for s in result.selected}, {"one", "two"})

    def test_tty_multiselect_installs_only_chosen_skills(self):
        source = self.base / "local"
        one = self.skill(source, "one")
        two = self.skill(source, "two")
        ui = FakeSelectionUI(selected=(two,))
        report = self.add(str(source), ui=ui)
        self.assertEqual({s.target for s in ui.offered}, {one, two})
        self.assertEqual([s.name for s in report.selected], ["two"])
        self.assertFalse((self.cwd / ".agents/skills/one").exists())

    def test_cancelled_or_invalid_selection_never_installs(self):
        source = self.base / "local"
        self.skill(source, "one")
        self.skill(source, "two")
        for selected in (None, (), (self.base / "outside",)):
            with self.subTest(selected=selected), self.assertRaises(WorkspaceError):
                self.add(str(source), ui=FakeSelectionUI(selected=selected))
            self.assertFalse((self.cwd / ".agents").exists())
            self.assertIn("local", read_toml(self.config)["source"])

    def test_all_does_not_bypass_duplicate_names_and_resolves_before_writes(self):
        source = self.base / "local"
        self.skill(source, "safe")
        a = self.skill(source, "a/duplicate")
        b = self.skill(source, "b/duplicate")
        with self.assertRaisesRegex(WorkspaceError, "duplicate discovered"):
            self.add(
                str(source), all_skills=True, ui=FakeSelectionUI(interactive=False)
            )
        self.assertFalse((self.cwd / ".agents").exists())
        ui = FakeSelectionUI(conflict=b)
        result = self.add("local", all_skills=True, ui=ui)
        self.assertEqual(len(ui.conflicts), 1)
        self.assertEqual({c.target for c in result.selected}, {source / "safe", b})
        self.assertNotEqual((self.cwd / ".agents/skills/duplicate").resolve(), a)

    def test_all_selectors_validated_before_any_install(self):
        source = self.base / "local"
        self.skill(source, "one")
        self.skill(source, "two")
        with self.assertRaisesRegex(WorkspaceError, "no candidates"):
            self.add(str(source), selectors=("one", "missing"))
        self.assertFalse((self.cwd / ".agents").exists())
        report = self.add("local", selectors=("one", "one"))
        self.assertEqual(len(report.selected), 1)

    def test_exact_reference_rejects_additional_selection_before_writes(self):
        self.skill(self.root, "one")
        for value in ("one", "workbench:one"):
            for options in ({"all_skills": True}, {"selectors": ("one",)}):
                with (
                    self.subTest(value=value, options=options),
                    self.assertRaisesRegex(WorkspaceError, "exact skill reference"),
                ):
                    self.add(value, **options)
        self.assertFalse((self.cwd / ".agents").exists())

    def test_dry_run_remote_is_provisional_and_local_has_concrete_plan(self):
        before = self.config.read_bytes()
        events = []
        with mock.patch(
            "subprocess.run", side_effect=AssertionError("no network or subprocess")
        ):
            result = self.add(
                "acme/repo", selectors=("one",), dry_run=True, progress=events.append
            )
        self.assertTrue(result.provisional)
        self.assertIn("not yet verified", "\n".join(e.message for e in events))
        self.assertEqual(self.config.read_bytes(), before)
        source = self.base / "local"
        self.skill(source, "one")
        result = self.add(str(source), dry_run=True)
        self.assertFalse(result.provisional)
        self.assertEqual(len(result.selected), 1)
        self.assertEqual(self.config.read_bytes(), before)
        self.assertFalse((self.root / "checkouts").exists())
        self.assertFalse((self.cwd / ".agents").exists())

    def test_dry_run_multiskill_does_not_prompt(self):
        source = self.base / "local"
        self.skill(source, "one")
        self.skill(source, "two")
        ui = mock.Mock()
        result = self.add(str(source), dry_run=True, ui=ui)
        self.assertTrue(result.provisional)
        ui.choose_skills.assert_not_called()
        self.assertFalse((self.cwd / ".agents").exists())

    def test_cli_short_selectors_target_options_and_multi_value_normalizer(self):
        source = self.base / "local"
        self.skill(source, "one")
        self.skill(source, "two")
        destination = self.base / "target"
        args = [
            "skill",
            "add",
            str(source),
            "-s",
            "one",
            "-s",
            "two",
            "-r",
            str(self.root),
            "-p",
            str(destination),
        ]
        with (
            contextlib.chdir(self.cwd),
            contextlib.redirect_stdout(io.StringIO()),
            self.assertRaises(SystemExit) as stopped,
        ):
            cli.main(args)
        self.assertEqual(stopped.exception.code, 0)
        self.assertEqual({p.name for p in destination.iterdir()}, {"one", "two"})
        self.run_cli(
            "skill",
            "add",
            "local",
            "--all",
            "--skill",
            "one",
            "-r",
            str(self.root),
            expected=2,
        )

    def test_cli_multiselect_adapter_is_not_constructed_with_preselected_skills(self):
        candidates = (
            operations.SkillLinkCandidate("one", "source", self.base / "one"),
        )
        with mock.patch("questionary.checkbox") as checkbox:
            checkbox.return_value.unsafe_ask.return_value = [candidates[0].target]
            selected = skill_ui.QuestionarySkillConflictUI().choose_skills(candidates)
        self.assertEqual(selected, (candidates[0].target,))
        self.assertFalse(checkbox.call_args.kwargs["choices"][0].checked)

    def test_completion_lists_sources_and_source_selectors_without_fetching(self):
        source = self.base / "local"
        self.skill(source, "one")
        self.registry["source"]["named"] = {"path": str(source)}
        self.save()
        root_arg = shlex.quote(self.root.as_posix())
        for command in CommandGroup.command_names("skill", "add"):
            for words, index, expected in [
                (f"hgc skill {command} -r {root_arg} ", 5, "named"),
                (f"hgc skill {command} named -r {root_arg} --skill ", 7, "one"),
            ]:
                with self.subTest(command=command, words=words):
                    with mock.patch(
                        "subprocess.run",
                        side_effect=AssertionError("completion is read-only"),
                    ):
                        result = self.run_cli(
                            env={
                                "_HGC_COMPLETE": "complete_bash",
                                "COMP_WORDS": words,
                                "COMP_CWORD": str(index),
                            }
                        )
                    self.assertIn(expected, result.stdout.splitlines())
                    self.assertEqual(result.stderr, "")

    def test_missing_workspace_and_invalid_config_are_clean_errors(self):
        before = self.config.read_bytes()
        with self.assertRaisesRegex(WorkspaceError, "missing config directory"):
            operations.add_skills(
                skill="acme/repo", root_value=str(self.base / "missing"), cwd=self.cwd
            )
        self.assertEqual(self.config.read_bytes(), before)
        self.config.write_text("invalid = [")
        self.run_cli("skill", "add", "acme/repo", "-r", str(self.root), expected=1)
        self.assertFalse((self.root / "checkouts").exists())

    def test_profile_installs_all_declared_skills_and_supports_global_with_root(self):
        first = self.base / "first-source"
        second = self.base / "second-source"
        one = self.skill(first, "one")
        self.skill(first, "ignored")
        two = self.skill(second, "nested/two")
        self.registry["source"]["first"] = {"path": str(first)}
        self.registry["source"]["second"] = {"path": str(second)}
        self.save()
        profile_path = self.config.parent / "profiles/dev/config.toml"
        write_toml(
            profile_path,
            {
                "skill": {
                    "first": {"include": ["one"]},
                    "second": {"exclude": []},
                }
            },
        )
        before_config = self.config.read_bytes()
        before_profile = profile_path.read_bytes()

        preview = self.run_cli(
            "skill",
            "add",
            "-P",
            "dev",
            "-r",
            str(self.root),
            "-d",
            "planned",
            "--dry-run",
        )
        self.assertIn("one", preview.stdout)
        self.assertIn("two", preview.stdout)
        self.assertFalse((self.cwd / "planned").exists())

        self.run_cli("skill", "add", "-P", "dev", "-r", str(self.root))
        default_dir = self.cwd / ".agents" / "skills"
        self.assertEqual((default_dir / "one").resolve(), one.resolve())
        self.assertEqual((default_dir / "two").resolve(), two.resolve())
        self.assertFalse((default_dir / "ignored").exists())

        home = self.base / "user-home"
        with mock.patch.object(Path, "home", return_value=home):
            self.run_cli("skill", "add", "-P", "dev", "-r", str(self.root), "-g")
        global_dir = home / ".agents" / "skills"
        self.assertEqual((global_dir / "one").resolve(), one.resolve())
        self.assertEqual((global_dir / "two").resolve(), two.resolve())
        self.assertEqual(self.config.read_bytes(), before_config)
        self.assertEqual(profile_path.read_bytes(), before_profile)

    def test_profile_unknown_and_missing_checkout_fail_without_writes(self):
        self.registry["source"]["acme/missing"] = {
            "remote": {"url": "https://example.invalid/acme/missing.git"}
        }
        self.save()
        write_toml(
            self.config.parent / "profiles/dev/config.toml",
            {"skill": {"acme/missing": {}}},
        )

        unknown = self.run_cli(
            "skill", "add", "-P", "missing-profile", "-r", str(self.root), expected=1
        )
        self.assertIn("unknown profile: missing-profile", unknown.stderr)
        self.assertFalse((self.config.parent / "profiles/missing-profile").exists())

        with mock.patch.object(
            source_operations,
            "sync_source",
            side_effect=AssertionError("profile install must not fetch"),
        ):
            missing = self.run_cli(
                "skill", "add", "-P", "dev", "-r", str(self.root), expected=1
            )
        self.assertIn("acme/missing", missing.stderr)
        self.assertFalse((self.cwd / ".agents").exists())

    def test_profile_and_skill_argument_validation_and_conflicts(self):
        first = self.base / "first-source"
        second = self.base / "second-source"
        self.skill(first, "dup")
        self.skill(second, "dup")
        self.registry["source"]["first"] = {"path": str(first)}
        self.registry["source"]["second"] = {"path": str(second)}
        self.save()
        write_toml(
            self.config.parent / "profiles/dup/config.toml",
            {"skill": {"first": {}, "second": {}}},
        )

        for args in (
            ("skill", "add"),
            ("skill", "add", "first:dup", "-P", "dup", "-r", str(self.root)),
            ("skill", "add", "-P", "dup", "--skill", "dup", "-r", str(self.root)),
            ("skill", "add", "-P", "dup", "--all", "-r", str(self.root)),
            ("skill", "add", "-P", "dup", "--source-name", "first", "-r", str(self.root)),
            ("skill", "add", "-P", "dup", "--ref", "main", "-r", str(self.root)),
            ("skill", "add", "first:dup", "-r", str(self.root), "-g"),
            ("skill", "add", "-P", "dup", "-r", str(self.root), "-c", str(self.root)),
        ):
            with self.subTest(args=args):
                self.run_cli(*args, expected=2)

        with self.assertRaisesRegex(WorkspaceError, "specify a skill input or --profile/-P"):
            operations.add_skills(cwd=self.cwd, root_value=str(self.root))
        with self.assertRaisesRegex(WorkspaceError, "cannot combine a skill argument with --profile"):
            operations.add_skills(
                skill="first:dup",
                profile_name="dup",
                cwd=self.cwd,
                root_value=str(self.root),
            )
        with self.assertRaisesRegex(WorkspaceError, "--profile cannot be combined"):
            operations.add_skills(
                profile_name="dup",
                all_skills=True,
                cwd=self.cwd,
                root_value=str(self.root),
            )

        conflict = self.run_cli(
            "skill", "add", "-P", "dup", "-r", str(self.root), expected=1
        )
        self.assertIn("narrow the skill include selector", conflict.stderr)
        self.assertNotIn("use an exact --skill selector", conflict.stderr)

        report = operations.add_skills(
            profile_name="dup",
            cwd=self.cwd,
            root_value=str(self.root),
            ui=FakeSelectionUI(interactive=True, conflict=second / "dup"),
        )
        self.assertIsNone(report.source)
        self.assertFalse(report.registered)
        self.assertEqual(
            (self.cwd / ".agents/skills/dup").resolve(), (second / "dup").resolve()
        )

    def test_copy_and_link_mode_work_for_skill_and_profile_modes(self):
        from hagency_cli.workspace import skills as workspace_skills

        source = self.base / "copy-source"
        one = self.skill(source, "one", "copy-body")
        self.registry["source"]["local"] = {"path": str(source)}
        self.save()
        write_toml(
            self.config.parent / "profiles/dev/config.toml",
            {"skill": {"local": {"include": ["one"]}}},
        )

        # Single-skill --copy / -cp
        single_dest = self.cwd / "single-copy"
        self.run_cli(
            "skill",
            "add",
            "local:one",
            "-r",
            str(self.root),
            "-p",
            str(single_dest),
            "-cp",
        )
        copied = single_dest / "one"
        self.assertTrue(copied.is_dir())
        self.assertFalse(copied.is_symlink())
        self.assertEqual(
            (copied / "SKILL.md").read_text(encoding="utf-8"),
            (one / "SKILL.md").read_text(encoding="utf-8"),
        )
        overwrite = self.run_cli(
            "skill",
            "add",
            "local:one",
            "-r",
            str(self.root),
            "-p",
            str(single_dest),
            "--copy",
            expected=1,
        )
        self.assertIn("refusing to overwrite existing skill destination", overwrite.stderr)

        # Profile --copy
        profile_dest = self.cwd / "profile-copy"
        self.run_cli(
            "skill",
            "add",
            "-P",
            "dev",
            "-r",
            str(self.root),
            "-p",
            str(profile_dest),
            "--copy",
        )
        profile_copied = profile_dest / "one"
        self.assertTrue(profile_copied.is_dir())
        self.assertFalse(profile_copied.is_symlink())

        # Mutual exclusion between --copy/-cp and --link-mode
        for mode in ("symlink", "junction", "copy"):
            with self.subTest(mode=mode):
                result = self.run_cli(
                    "skill",
                    "add",
                    "local:one",
                    "-r",
                    str(self.root),
                    "-cp",
                    "--link-mode",
                    mode,
                    expected=2,
                )
                self.assertIn("--copy, --link-mode", result.stderr)

        # Unsupported junction on non-Windows fails before registering or cloning
        origin = self.origin(name="never-cloned")
        with mock.patch.object(
            workspace_skills, "is_windows_platform", return_value=False
        ):
            failed = self.run_cli(
                "skill",
                "add",
                origin.as_uri(),
                "-r",
                str(self.root),
                "--link-mode",
                "junction",
                expected=1,
            )
        self.assertIn("skill link mode junction is only supported on Windows", failed.stderr)
        self.assertNotIn("acme/never-cloned", read_toml(self.config).get("source", {}))
        self.assertFalse((self.root / "checkouts/acme/never-cloned").exists())

        # Windows symlink error hints at junction and -cp
        with (
            mock.patch.object(
                workspace_skills, "is_windows_platform", return_value=True
            ),
            mock.patch.object(
                workspace_skills.os,
                "symlink",
                side_effect=OSError("permission denied"),
            ),
        ):
            win_err = self.run_cli(
                "skill",
                "add",
                "local:one",
                "-r",
                str(self.root),
                "-d",
                "win-target",
                "--link-mode",
                "symlink",
                expected=1,
            )
        self.assertIn("--link-mode junction, or use -cp", win_err.stderr)

    def test_completion_profile_flag_completes_profiles_and_suppresses_skill_args(self):
        source = self.base / "local"
        self.skill(source, "one")
        self.registry["source"]["named"] = {"path": str(source)}
        self.save()
        write_toml(self.config.parent / "profiles/dev/config.toml", {"skill": {"named": {}}})
        root_arg = shlex.quote(self.root.as_posix())

        profiles = self.run_cli(
            env={
                "_HGC_COMPLETE": "complete_bash",
                "COMP_WORDS": f"hgc skill add -r {root_arg} -P ",
                "COMP_CWORD": "6",
            }
        )
        self.assertIn("dev", profiles.stdout.splitlines())

        suppressed = self.run_cli(
            env={
                "_HGC_COMPLETE": "complete_bash",
                "COMP_WORDS": f"hgc skill add -r {root_arg} -P dev ",
                "COMP_CWORD": "7",
            }
        )
        self.assertEqual(suppressed.stdout.strip(), "")

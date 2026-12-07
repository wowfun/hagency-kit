import contextlib
import os
import shlex
import subprocess
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from typer.testing import CliRunner

from hagency_cli import cli
from hagency_cli.workspace.config import write_toml
from hagency_cli.workspace.git import git_process
from hagency_cli.workspace.skill_check import check_skills
from tests.support import IsolatedConfig, directory_link


class SkillCheckTests(IsolatedConfig, unittest.TestCase):
    def setUp(self):
        self.base = Path(self.enterContext(tempfile.TemporaryDirectory()))
        self.config = self.base / "config"
        self.install = self.base / ".agents/skills"
        self.install.mkdir(parents=True)
        self.local = self.base / "local"
        self.local.mkdir()
        self.origin = self.base / "origin"
        self.checkout = self.base / "repos/owner/repo"
        self.data = {
            "defaults": {"checkout_dir": "../repos"},
            "source": {
                "local": {"path": "../local"},
                "owner/repo": {"remote": {"url": self.origin.as_uri()}},
            },
        }
        write_toml(self.config / "config.toml", self.data)
        self.enterContext(
            patch.dict(
                os.environ,
                {"GIT_CONFIG_GLOBAL": os.devnull, "GIT_CONFIG_NOSYSTEM": "1"},
            )
        )

    def command(self, *args, code=0):
        with contextlib.chdir(self.base):
            result = CliRunner().invoke(
                cli.app, [*args, "--config", str(self.config)], catch_exceptions=False
            )
        self.assertEqual(result.exit_code, code, result.output)
        return result.output

    def git(self, *args, date=None, cwd=None):
        env = os.environ.copy()
        if date:
            env.update(GIT_AUTHOR_DATE=date, GIT_COMMITTER_DATE=date)
        return subprocess.check_output(
            ["git", *args],
            cwd=cwd or self.origin,
            env=env,
            stderr=subprocess.STDOUT,
            text=True,
        ).strip()

    def skill(self, path):
        path.mkdir(parents=True, exist_ok=True)
        (path / "SKILL.md").write_text("# Skill", encoding="utf-8")

    def remote(self):
        self.origin.mkdir()
        self.git("init", "-b", "main")
        self.git("config", "uploadpack.allowFilter", "true")
        for name, date in (("one", "2001-01-01"), ("two", "2002-02-02")):
            self.skill(self.origin / name)
            self.commit(date)
        self.command("s", "sync", "repo")
        for name in ("one", "two"):
            self.command("skill", "add", f"repo:{name}")

    def commit(self, date):
        self.git("add", "-A")
        self.git(
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
            "commit",
            "-m",
            date,
            date=date + "T12:00:00Z",
        )

    def test_blobless_per_skill_dates_and_offline_moves_and_removals(self):
        self.remote()
        self.assertEqual(
            self.git("config", "remote.origin.partialclonefilter", cwd=self.checkout),
            "blob:none",
        )
        with (
            patch(
                "hagency_cli.workspace.source_history.inspect_remote_status",
                side_effect=AssertionError,
            ),
            patch(
                "hagency_cli.workspace.source_history.git_process", wraps=git_process
            ) as read,
        ):
            report = check_skills(cwd=self.base, config_value=str(self.config))
        log_calls = [call for call in read.call_args_list if "log" in call.args[0]]
        self.assertTrue(log_calls)
        self.assertTrue(
            all(call.kwargs["env"]["GIT_NO_LAZY_FETCH"] == "1" for call in log_calls)
        )
        one, two = report.items
        self.assertLess(one.updated_at, two.updated_at)
        self.assertEqual(one.synced_at, two.synced_at)
        self.assertGreater(one.synced_at, two.updated_at)
        self.assertIn("2001-01-01", self.command("skill", "check", "one", "-S", "repo"))
        self.assertIn(
            "stale",
            self.command("skill", "check", "--strict", "--stale-days", "30", code=1),
        )
        (self.origin / "nested").mkdir()
        self.git("mv", "one", "nested/one")
        self.git("rm", "-r", "two")
        self.commit("2003-03-03")
        self.command("s", "sync", "repo")
        output = self.command("skill", "check", code=1)
        self.assertIn("hgc skill add owner/repo:nested/one", output)
        self.assertRegex(output, r"two\s+removed")

    def test_shallow_dates_are_bounded_until_sync_without_depth(self):
        self.data["defaults"]["depth"] = 1
        write_toml(self.config / "config.toml", self.data)
        self.remote()
        self.assertIn("shallow", self.command("skill", "check", "one", "--strict"))
        del self.data["defaults"]["depth"]
        write_toml(self.config / "config.toml", self.data)
        self.assertIn(
            "shallow", self.command("skill", "check", "one", "--strict", code=1)
        )
        preview = self.command("s", "sync", "repo", "--dry-run")
        self.assertIn("--filter=blob:none --unshallow", preview)
        self.assertIn("Would download full history", preview)
        self.assertIn("Downloading full history", self.command("s", "sync", "repo"))
        self.assertIn("2001-01-01", self.command("skill", "check", "one", "--strict"))

    def test_remote_checks_do_not_change_local_refs_or_fetch_head(self):
        self.remote()
        before = self.git("show-ref", cwd=self.checkout)
        fetch_head = self.checkout / ".git/FETCH_HEAD"
        fetched = fetch_head.stat().st_mtime_ns if fetch_head.exists() else None
        self.skill(self.origin / "three")
        self.commit("2003-03-03")
        output = self.command("skill", "check", "--remote", "--strict", code=1)
        self.assertIn("behind", output)
        self.assertEqual(output.count("warning: behind:"), 1)
        self.assertEqual(self.git("show-ref", cwd=self.checkout), before)
        self.assertEqual(
            fetch_head.stat().st_mtime_ns if fetch_head.exists() else None, fetched
        )
        self.git(
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
            "commit",
            "--allow-empty",
            "-m",
            "local",
            cwd=self.checkout,
        )
        self.assertIn("diverged", self.command("skill", "check", "one", "--remote"))
        self.git("branch", "-m", "other")
        self.assertIn(
            "remote-missing", self.command("skill", "check", "--remote", code=1)
        )

    def test_first_qualified_tag_checkout_is_blobless_and_checks_peeled_tip(self):
        self.origin.mkdir()
        self.git("init", "-b", "main")
        self.git("config", "uploadpack.allowFilter", "true")
        self.skill(self.origin / "tagged")
        self.commit("2003-03-03")
        self.git(
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
            "tag",
            "-a",
            "v1",
            "-m",
            "v1",
        )
        self.data["source"]["owner/repo"]["remote"]["ref"] = "refs/tags/v1"
        write_toml(self.config / "config.toml", self.data)
        output = self.command("s", "sync", "repo")
        self.assertIn("--filter=blob:none", output)
        self.assertEqual(
            self.git("config", "remote.origin.partialclonefilter", cwd=self.checkout),
            "blob:none",
        )
        self.command("skill", "add", "repo:tagged")
        self.assertRegex(
            self.command("skill", "check", "--remote", "--strict"), r"tagged\s+ok"
        )

    def test_destinations_copies_archives_and_broken_links(self):
        self.skill(self.install / "copy")
        (self.install / "invalid").mkdir()
        self.skill(self.local / "archive/demo")
        directory_link(self.install / "demo", self.local / "archive/demo")
        self.assertIn(
            "deprecated", self.command("skill", "check", "demo", "-d", str(self.base))
        )
        self.assertIn(
            "deprecated", self.command("skill", "check", "demo", "--strict", code=1)
        )
        self.assertIn(
            "invalid",
            self.command("skill", "check", "invalid", "-p", str(self.install), code=1),
        )
        with patch.object(Path, "home", return_value=self.base):
            self.assertIn("copied", self.command("skill", "check", "copy", "-g"))
        other = self.base / "outside"
        other.mkdir()
        directory_link(self.install / "broken", other)
        other.rmdir()
        self.assertIn("broken", self.command("skill", "check", "broken", code=1))
        self.command("skill", "check", "-P", "dev", "-p", str(self.install), code=2)

    def test_profile_moves_source_missing_excludes_and_name_conflicts(self):
        config = self.config / "profiles/dev/config.toml"
        self.skill(self.local / "new/demo")
        write_toml(
            config, {"skill": {"local": {"include": ["old/demo"]}, "owner/repo": {}}}
        )
        output = self.command("skill", "check", "-P", "dev", code=1)
        self.assertIn("removed", output)
        self.assertIn("possible replacement: local:new/demo", output)
        self.assertNotIn("hgc skill add", output)
        self.assertIn("source-missing", output)
        self.skill(self.local / "second/demo")
        write_toml(config, {"skill": {"local": {}}})
        self.assertIn(
            "selection-error", self.command("skill", "check", "-P", "dev", code=1)
        )
        write_toml(config, {"skill": {"local": {"exclude": ["second/demo"]}}})
        self.assertRegex(self.command("skill", "check", "-P", "dev"), r"demo\s+ok")

    def test_source_shorthand_requires_unique_owner_and_exact_ids_win(self):
        self.assertIn("name: owner/repo", self.command("s", "show", "repo"))
        self.assertIn(
            "Would remove source: owner/repo", self.command("s", "rm", "repo", "-n")
        )
        self.assertIn(
            "[1/1] owner/repo", self.command("s", "sync", "repo", "owner/repo", "-n")
        )
        self.data["source"]["other/repo"] = {"path": "../other"}
        write_toml(self.config / "config.toml", self.data)
        for args in (
            ("s", "show", "repo"),
            ("s", "sync", "repo", "-n"),
            ("s", "rm", "repo", "-n"),
            ("skill", "list", "-S", "repo"),
            ("skill", "check", "-S", "repo"),
            ("skill", "add", "repo:one", "-n"),
        ):
            with self.subTest(args=args):
                self.assertIn("other/repo, owner/repo", self.command(*args, code=1))
        self.data["source"]["repo"] = {"path": "../local"}
        write_toml(self.config / "config.toml", self.data)
        self.assertIn("name: repo\n", self.command("s", "show", "repo"))
        self.assertIn(
            "Would remove source: repo", self.command("s", "rm", "repo", "-n")
        )

    def test_scan_ignores_container_metadata_but_checks_named_directories(self):
        self.skill(self.install / "real")
        (self.install / ".gitkeep").touch()
        (self.install / "README.md").touch()
        (self.install / "notes").mkdir()
        output = self.command("skill", "check", "--strict")
        self.assertIn(str(self.install), output)
        self.assertRegex(output, r"real\s+copied")
        for name in (".gitkeep", "README.md", "notes"):
            self.assertNotIn(name, output)
        self.assertRegex(
            self.command("skill", "check", "notes", code=1), r"notes\s+invalid"
        )

    def test_unrelated_same_named_skill_is_not_a_move(self):
        target = self.base / "unregistered" / "demo"
        target.mkdir(parents=True)
        directory_link(self.install / "demo", target)
        target.rmdir()
        self.skill(self.local / "demo")
        output = self.command("skill", "check", code=1)
        self.assertRegex(output, r"demo\s+broken")
        self.assertIn("possible replacement: local:demo", output)
        self.assertNotIn("hgc skill add", output)

    def test_two_links_to_one_git_skill_share_one_history_query(self):
        self.remote()
        directory_link(self.install / "alias", self.checkout / "one")
        with patch(
            "hagency_cli.workspace.source_history.git_process", wraps=git_process
        ) as read:
            report = check_skills(
                cwd=self.base, names=("one", "alias"), config_value=str(self.config)
            )
        self.assertEqual(len(report.items), 2)
        self.assertEqual(report.items[0].updated_at, report.items[1].updated_at)
        self.assertEqual(sum("log" in call.args[0] for call in read.call_args_list), 1)

    def test_empty_scope_unknown_name_and_wide_table_cells(self):
        self.assertIn("No skills to check.", self.command("skill", "check"))
        self.assertIn("error: not-found:", self.command("skill", "check", "unknown", code=1))
        for name in ("x", "中"):
            self.skill(self.install / name)
        output = self.command("skill", "check")
        self.assertIn("\n中     copied", output)
        self.assertIn("\nx      copied", output)
        self.assertIn("Checked 2 entries: 0 with errors, 0 with warnings.", output)

    def test_batch_dates_agree_with_git_across_merge_and_side_branch(self):
        self.origin.mkdir()
        self.git("init", "-b", "main")
        self.git("config", "uploadpack.allowFilter", "true")
        names = (
            "left",
            "right",
            "merge-only",
            "old",
            "nested/bracket[1]",
            "with space",
        )
        for name in names:
            self.skill(self.origin / name)
        self.commit("2001-01-01")
        self.git("checkout", "-b", "side")
        (self.origin / "right/SKILL.md").write_text("side")
        self.commit("2002-02-02")
        self.git("checkout", "main")
        (self.origin / "left/SKILL.md").write_text("main")
        self.commit("2003-03-03")
        self.git(
            "-c",
            "user.name=Test",
            "-c",
            "user.email=test@example.invalid",
            "merge",
            "--no-commit",
            "--no-ff",
            "side",
        )
        (self.origin / "merge-only/SKILL.md").write_text("merge")
        self.commit("2004-04-04")
        self.command("source", "sync", "repo")
        for name in names:
            directory_link(self.install / Path(name).name, self.checkout / name)
        with patch(
            "hagency_cli.workspace.source_history.git_process", wraps=git_process
        ) as read:
            result = check_skills(cwd=self.base, config_value=str(self.config))
        calls = [call for call in read.call_args_list if "log" in call.args[0]]
        self.assertLess(len(calls), len(names))
        for item in result.items:
            expected = self.git(
                "--literal-pathspecs",
                "log",
                "-1",
                "--format=%ct",
                "--",
                item.selector,
                cwd=self.checkout,
            )
            self.assertEqual(item.updated_at, float(expected), item.name)

    def test_unknown_sync_time_is_not_fabricated_from_ref_maintenance(self):
        self.remote()
        git_dir = self.checkout / ".git"
        (git_dir / "FETCH_HEAD").write_bytes(b"")
        original = (
            check_skills(cwd=self.base, config_value=str(self.config))
            .items[0]
            .synced_at
        )
        self.assertIsNotNone(original)
        self.git("pack-refs", "--all", cwd=self.checkout)
        os.utime(git_dir / "HEAD", (1234567890, 1234567890))
        self.assertEqual(
            check_skills(cwd=self.base, config_value=str(self.config))
            .items[0]
            .synced_at,
            original,
        )
        (git_dir / "logs/HEAD").unlink()
        self.assertIsNone(
            check_skills(cwd=self.base, config_value=str(self.config))
            .items[0]
            .synced_at
        )

    def test_unreadable_subtree_reports_an_error_instead_of_a_partial_date(self):
        self.skill(self.install / "copied")
        unreadable = self.install / "copied/restricted"
        unreadable.mkdir()
        scandir = os.scandir

        def guard(path):
            if path == str(unreadable) or path == unreadable:
                raise PermissionError(f"cannot read {path}")
            return scandir(path)

        with patch("os.scandir", side_effect=guard):
            output = self.command("skill", "check", "copied", code=1)
        self.assertIn("error: invalid: cannot read", output)

    def test_sync_preserves_existing_full_clone_and_partial_filters(self):
        self.origin.mkdir()
        self.git("init", "-b", "main")
        self.git("config", "uploadpack.allowFilter", "true")
        self.skill(self.origin / "one")
        self.commit("2001-01-01")
        for owner, options in (("full", []), ("partial", ["--filter=tree:0"])):
            path = self.base / "repos" / owner / "repo"
            self.git("clone", *options, self.origin.as_uri(), str(path))
            self.data["source"][f"{owner}/repo"] = {
                "remote": {"url": self.origin.as_uri()}
            }
        write_toml(self.config / "config.toml", self.data)
        self.skill(self.origin / "two")
        self.commit("2002-01-01")
        self.command("s", "sync", "full/repo", "partial/repo")
        full = self.base / "repos/full/repo"
        self.assertTrue((full / "two/SKILL.md").is_file())
        self.assertNotIn("promisor", self.git("config", "--local", "--list", cwd=full))
        self.assertFalse(list((full / ".git/objects/pack").glob("*.promisor")))
        self.assertEqual(
            self.git(
                "config",
                "remote.origin.partialclonefilter",
                cwd=self.base / "repos/partial/repo",
            ),
            "tree:0",
        )

    def test_variadic_completion_uses_destination_or_profile_and_omits_used_names(self):
        self.skill(self.install / "installed")
        self.skill(self.local / "selected")
        self.data["tool"] = {"one": {}, "two": {}}
        write_toml(self.config / "config.toml", self.data)
        write_toml(self.config / "profiles/dev/config.toml", {"skill": {"local": {}}})

        def complete(*args):
            words = ["hgc", *args, "--config", self.config.as_posix()]
            env = {
                "_HGC_COMPLETE": "complete_bash",
                "COMP_WORDS": shlex.join(words) + " ",
                "COMP_CWORD": str(len(words)),
            }
            with contextlib.chdir(self.base):
                result = CliRunner().invoke(cli.app, [], env=env, prog_name="hgc")
            self.assertEqual(result.exit_code, 0, result.output)
            return [name for name in result.stdout.splitlines() if name]

        self.assertEqual(complete("skill", "check"), ["installed"])
        self.assertEqual(complete("skill", "check", "-P", "dev"), ["selected"])
        self.assertEqual(complete("skill", "check", "installed"), [])
        self.assertEqual(complete("tool", "check", "one"), ["two"])

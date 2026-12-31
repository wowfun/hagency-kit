import contextlib
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

from typer.testing import CliRunner

from hagency_cli.cli import app
from hagency_cli.paths import user_config_dir
from hagency_cli.workspace.config import read_toml, write_toml
from hagency_cli.workspace.discovery import WORKSPACE_CONFIG_REL
from tests.support import IsolatedConfig, directory_link


class ConfigObjectTests(IsolatedConfig, unittest.TestCase):
    def setUp(self):
        self.base = Path.cwd() / WORKSPACE_CONFIG_REL
        self.config = self.base / "config.toml"
        self.dev = self.base / "profiles/dev/config.toml"
        self.source = Path.cwd() / "content"
        for selector in ("one", "group/two", "group/three", "archive/old"):
            path = self.source / selector
            path.mkdir(parents=True)
            (path / "SKILL.md").write_text("# test")
        write_toml(self.config, {"source": {"owner/repo": {"path": "content"}}})

    def cli(self, *args, code=0):
        result = CliRunner().invoke(app, list(args), catch_exceptions=False)
        self.assertEqual(result.exit_code, code, result.output)
        return result.output

    def test_batch_edits_use_canonical_ids_and_only_change_declarations(self):
        self.cli("c", "a", "-t", "profile", "dev")
        original = self.dev.read_bytes()
        args = ("c", "a", "-P", "dev", "repo:one", "repo:group/two")
        preview = self.cli(*args, "-n")
        self.assertIn(str(self.dev), preview)
        self.assertIn('+[skill."owner/repo"]', preview)
        self.assertEqual(self.dev.read_bytes(), original)
        with patch(
            "subprocess.Popen",
            side_effect=AssertionError("not a transfer or installation"),
        ):
            self.cli(*args)
        self.assertEqual(
            read_toml(self.dev)["skill"],
            {"owner/repo": {"include": ["one", "group/two"]}},
        )
        self.assertIn("Unchanged", self.cli(*args))
        self.assertFalse((Path.cwd() / ".agents/skills").exists())
        self.cli("c", "rm", "-P", "dev", "owner/repo:one", "repo:group/two")
        self.assertNotIn("owner/repo", read_toml(self.dev).get("skill", {}))

    def test_checkout_override_matches_completion_and_saved_selector(self):
        data = {
            "defaults": {"checkout_dir": "default"},
            "source": {
                "owner/repo": {
                    "remote": {"url": "https://example.invalid/owner/repo.git"}
                }
            },
        }
        write_toml(self.config, data)
        marker = Path("alternative/owner/repo/nested/only/SKILL.md")
        marker.parent.mkdir(parents=True)
        marker.touch()
        result = CliRunner().invoke(
            app,
            [],
            prog_name="hgc",
            env={
                "_HGC_COMPLETE": "complete_bash",
                "COMP_WORDS": "hgc c a --checkout-dir alternative repo:n",
                "COMP_CWORD": "5",
            },
        )
        self.assertEqual(result.exit_code, 0, result.output)
        self.assertIn("repo:nested/only", result.stdout.splitlines())
        self.cli("c", "a", "--checkout-dir", "alternative", "repo:only")
        self.assertEqual(
            read_toml(self.config)["skill"]["owner/repo"]["include"], ["nested/only"]
        )
        self.assertEqual(read_toml(self.config)["source"], data["source"])

    def test_inherited_all_subtrees_and_overlapping_exclusions(self):
        data = read_toml(self.config)
        data["skill"] = {"owner/repo": {"exclude": ["group"]}}
        write_toml(self.config, data)
        original = self.config.read_bytes()
        self.assertIn(
            "broader exclusion",
            self.cli("c", "a", "-P", "dev", "repo:group/two", code=1),
        )
        self.assertFalse(self.dev.exists())
        self.cli("c", "a", "-P", "dev", "repo:group")
        self.assertNotIn(
            "group", read_toml(self.dev)["skill"]["owner/repo"].get("exclude", [])
        )
        self.cli("c", "rm", "-P", "dev", "repo:one")
        selection = read_toml(self.dev)["skill"]["owner/repo"]
        self.assertEqual(selection["exclude"], ["one"])
        self.assertNotIn("include", selection)
        self.assertNotIn("owner/repo:one", self.cli("skill", "ls", "-P", "dev"))
        self.cli("c", "rm", "-P", "dev", "repo:*")
        self.assertEqual(read_toml(self.dev)["skill"]["owner/repo"], {"enabled": False})
        self.assertEqual(self.config.read_bytes(), original)
        self.cli("c", "a", "-P", "dev", "repo:group")
        self.cli("c", "rm", "-P", "dev", "repo:group/two")
        self.assertEqual(
            read_toml(self.dev)["skill"]["owner/repo"],
            {"include": ["group"], "exclude": ["group/two"]},
        )
        self.cli("c", "rm", "-P", "dev", "repo:group")
        self.assertEqual(read_toml(self.dev)["skill"]["owner/repo"], {"enabled": False})

    def test_whole_source_preserves_archive_semantics(self):
        self.cli("config", "add", "repo:*")
        self.cli("config", "add", "repo:archive/old")
        self.assertEqual(
            read_toml(self.config)["skill"]["owner/repo"]["include"],
            ["*", "archive/old"],
        )
        self.cli("config", "remove", "repo:archive/old")
        self.assertEqual(
            read_toml(self.config)["skill"]["owner/repo"], {"include": ["*"]}
        )

    def test_bare_skill_names_infer_their_source(self):
        self.cli("c", "a", "-P", "dev", "one", "two", "three")
        self.assertEqual(
            read_toml(self.dev)["skill"],
            {"owner/repo": {"include": ["one", "group/two", "group/three"]}},
        )
        self.cli("c", "rm", "-P", "dev", "two")
        self.assertEqual(
            read_toml(self.dev)["skill"]["owner/repo"]["include"],
            ["one", "group/three"],
        )
        other = Path.cwd() / "other/one"
        other.mkdir(parents=True)
        (other / "SKILL.md").write_text("# test")
        data = read_toml(self.config)
        data["source"]["second/repo"] = {"path": "other"}
        write_toml(self.config, data)
        before = self.dev.read_bytes()
        output = self.cli("c", "a", "-P", "dev", "one", code=1)
        self.assertIn("owner/repo:one", output)
        self.assertIn("second/repo:one", output)
        self.assertEqual(self.dev.read_bytes(), before)
        # Removal prefers the selected source and falls back to stored selectors.
        self.cli("c", "rm", "-P", "dev", "one")
        (self.source / "group/three/SKILL.md").unlink()
        (self.source / "group/three").rmdir()
        self.cli("c", "rm", "-P", "dev", "three")
        self.assertNotIn("owner/repo", read_toml(self.dev).get("skill", {}))
        self.assertIn("unknown skill: missing", self.cli("c", "rm", "missing", code=1))
        for bad in ("owner/repo", "group/two", "./content", ""):
            self.assertIn(
                "expected SOURCE:selector or a skill name",
                self.cli("c", "a", "-P", "dev", "two", bad, code=1),
            )
        # Presence of a source entry is not enough: it must still select the skill.
        write_toml(
            self.dev,
            {
                "skill": {
                    "owner/repo": {"exclude": ["one"]},
                    "second/repo": {"include": ["*"]},
                }
            },
        )
        self.cli("c", "rm", "-P", "dev", "one")
        self.assertEqual(
            read_toml(self.dev)["skill"],
            {
                "owner/repo": {"exclude": ["one"]},
                "second/repo": {"include": ["*"], "exclude": ["one"]},
            },
        )

    def test_atomic_validation_and_removal_after_upstream_deletion(self):
        data = read_toml(self.config)
        data["source"]["second/repo"] = {"path": "elsewhere"}
        write_toml(self.config, data)
        before = self.config.read_bytes()
        for bad in (
            "repo:one",
            "owner/repo:missing",
            "owner/repo:../outside",
            "owner/repo",
            "./content",
        ):
            self.cli("config", "add", "owner/repo:one", bad, code=1)
            self.assertEqual(self.config.read_bytes(), before)
        self.cli("c", "a", "owner/repo:one")
        (self.source / "one/SKILL.md").unlink()
        (self.source / "one").rmdir()
        self.cli("c", "rm", "owner/repo:one")
        self.assertNotIn("owner/repo", read_toml(self.config).get("skill", {}))

    def test_tool_edit_and_reference_guarded_source_removal(self):
        self.cli("c", "a", "-t", "tool", "ffmpeg")
        self.cli(
            "c",
            "a",
            "-t",
            "tool",
            "demo",
            "--install",
            "uv",
            "--version",
            ">=1",
            "--post-install-arg",
            "setup",
            "--post-install-arg",
            "chromium",
            "--depends-on",
            "ffmpeg",
        )
        self.assertEqual(
            read_toml(self.config)["tool"]["demo"]["post_install_args"],
            ["setup", "chromium"],
        )
        self.assertEqual(
            read_toml(self.config)["tool"]["demo"]["depends_on"],
            ["ffmpeg"],
        )
        self.cli("c", "a", "-t", "tool", "demo", "-P", "dev", "--version", "2")
        self.assertEqual(read_toml(self.dev)["tool"]["demo"]["version"], "2")
        self.assertIn("install: uv", self.cli("tool", "ls", "-P", "dev"))
        self.cli("c", "rm", "-t", "tool", "demo", "-P", "dev")
        self.assertEqual(read_toml(self.dev)["tool"]["demo"], {"enabled": False})
        self.cli("c", "a", "-t", "source", "kit", "--path", "content")
        self.cli("c", "a", "kit:one", "-P", "dev")
        self.assertIn("referenced", self.cli("c", "rm", "-t", "source", "kit", code=1))
        self.cli("c", "rm", "-P", "dev", "kit:*")
        self.cli("c", "rm", "-t", "source", "-P", "dev", "kit")
        self.assertEqual(read_toml(self.dev)["source"]["kit"], {"enabled": False})
        self.assertIn("kit", read_toml(self.config)["source"])
        self.cli("c", "rm", "-t", "source", "kit")
        self.assertTrue(self.source.is_dir())

    def test_declarative_remote_registration_no_fetch_and_redacted_previews(self):
        url = "https://user:password@example.invalid/acme/pack.git"
        args = ("c", "a", "-t", "source", url, "--checkout-dir", "./repos")
        for preview in (True, False):
            with patch("subprocess.Popen", side_effect=AssertionError):
                output = self.cli(*args, *(["-n"] if preview else []))
            self.assertNotIn("password", output)
            self.assertNotIn("token=", output)
        output = self.cli("c", "rm", "-t", "source", "pack", "-n")
        self.assertIn(str(self.config), output)
        self.assertNotIn("password", output)
        self.assertFalse((Path.cwd() / "repos").exists())

    def test_config_add_accepts_github_skill_directory_url_verbatim(self):
        url = "https://github.com/openartifactsai/open-artifacts/tree/main/skills/open-artifacts"
        source_id = "openartifactsai/open-artifacts"
        with patch(
            "subprocess.Popen",
            side_effect=AssertionError("declaration must be offline"),
        ):
            output = self.cli("config", "add", url, "-n")
            self.assertIn(source_id, output)
            self.assertNotIn(source_id, read_toml(self.config)["source"])
            self.cli("config", "add", url)
            self.assertIn("Unchanged", self.cli("config", "add", url))
        doc = read_toml(self.config)
        self.assertEqual(
            doc["source"][source_id]["remote"],
            {"url": f"https://github.com/{source_id}.git", "ref": "main"},
        )
        self.assertEqual(doc["skill"][source_id]["include"], ["skills/open-artifacts"])
        self.assertFalse((Path.cwd() / ".references").exists())
        self.assertFalse((Path.cwd() / ".agents/skills").exists())

    def test_skill_url_batch_rollback_ref_conflict_and_existing_registration(self):
        url = "https://github.com/acme/demo/tree/feature%2Fx/skills/name"
        before = self.config.read_bytes()
        self.cli("c", "a", url, "unknown:skill", code=1)
        self.assertEqual(before, self.config.read_bytes())
        data = read_toml(self.config)
        data["defaults"] = {"checkout_dir": "checkouts"}
        data["source"]["custom/id"] = {
            "remote": {"url": "https://github.com/acme/demo", "ref": "feature/x"}
        }
        write_toml(self.config, data)
        self.cli("c", "a", "-P", "dev", url.replace("%2F", "/"))
        self.assertEqual(
            read_toml(self.dev), {"skill": {"custom/id": {"include": ["skills/name"]}}}
        )
        self.cli("c", "a", url.replace("feature%2Fx", "main"), code=1)
        self.assertEqual(read_toml(self.config), data)

    def test_profiles_are_local_objects_and_force_is_scoped(self):
        self.cli("c", "a", "-g", "-t", "profile", "dev")
        self.cli("c", "a", "-t", "profile", "dev")
        extra = self.dev.parent / ".env"
        extra.touch()
        self.assertIn(".env", self.cli("c", "rm", "-t", "profile", "dev", "-n"))
        self.cli("c", "rm", "-t", "profile", "dev", code=1)
        self.assertTrue(extra.exists())
        self.cli("c", "rm", "-t", "profile", "dev", "--force")
        self.assertFalse(self.dev.parent.exists())
        self.assertTrue((user_config_dir() / "profiles/dev/config.toml").is_file())
        self.cli("c", "a", "-t", "profile", "dev")
        self.cli("c", "a", "-t", "profile", "dev", code=1)
        self.cli("c", "rm", "-t", "profile", "dev")
        self.assertFalse(self.dev.parent.exists())
        target = Path.cwd() / "external"
        target.mkdir()
        (target / "config.toml").touch()
        directory_link(self.dev.parent, target)
        self.cli("c", "rm", "-t", "profile", "dev", "--force", code=1)
        self.assertTrue((target / "config.toml").is_file())

    def test_profile_edit_targets_existing_included_profile(self):
        self.cli("c", "a", "-t", "profile", "dev")
        self.cli("c", "include", str(Path.cwd()))
        mount = Path.cwd() / "mount"
        self.cli("c", "init", "-c", str(mount))
        self.cli("c", "include", str(mount))
        for node in (self.base, mount):
            (node / "profiles/shared").mkdir(parents=True)
        with tempfile.TemporaryDirectory() as outside, contextlib.chdir(outside):
            self.assertIn(str(self.dev), self.cli("c", "a", "-P", "dev", "one"))
            self.cli("c", "a", "-P", "fresh", "two")
            self.cli("c", "a", "-g", "-P", "dev", "three")
            output = self.cli("c", "a", "-P", "shared", "one", code=1)
        self.assertIn(str(self.base), output)
        self.assertIn(str(mount), output)
        self.assertEqual(
            read_toml(self.dev)["skill"], {"owner/repo": {"include": ["one"]}}
        )
        profiles = user_config_dir() / "profiles"
        self.assertEqual(sorted(p.name for p in profiles.iterdir()), ["dev", "fresh"])
        # The explicit global layer copies the inherited selection before changing it.
        self.assertEqual(
            read_toml(profiles / "dev/config.toml")["skill"],
            {"owner/repo": {"include": ["one", "group/three"]}},
        )

    def test_usage_and_mounts(self):
        for args in (
            ("a", "repo:one", "--url", "unused"),
            ("a", "repo:one", "--version", "1"),
            ("a", "repo:one", "--post-install-arg", "x"),
            ("a", "repo:one", "--depends-on", "ffmpeg"),
            ("rm", "repo:one", "-f"),
            ("a", "-t", "profile", "-P", "dev", "other"),
            ("rm", "-t", "source", "first", "second"),
            ("a", "-t", "other", "object"),
        ):
            self.cli("c", *args, code=2)
        other = Path.cwd() / "mount"
        self.cli("c", "init", "-c", str(other))
        self.cli("c", "include", str(other))
        self.cli("c", "rm", str(other), code=1)
        self.assertIn(
            str(other), read_toml(user_config_dir() / "config.toml")["include"]
        )
        self.cli("c", "exclude", str(other))

    def test_removed_marker_cleanup_and_checked_inherited_edit(self):
        write_toml(self.dev, {"skill": {"owner/repo": {"exclude": ["one"]}}})
        (self.source / "one/SKILL.md").unlink()
        self.cli("c", "rm", "-P", "dev", "repo:one")
        self.assertEqual(
            read_toml(self.dev)["skill"]["owner/repo"].get("exclude", []), []
        )
        before = self.dev.read_bytes()

        def change_lower_layer(*args, **kwargs):
            data = read_toml(self.config)
            data["source"]["owner/repo"]["path"] = "a different source"
            write_toml(self.config, data)
            return write_toml(*args, **kwargs)

        with patch(
            "hagency_cli.workspace.operations.config_objects.write_toml",
            side_effect=change_lower_layer,
        ):
            self.assertIn(
                "retry", self.cli("c", "rm", "-P", "dev", "repo:group/two", code=1)
            )
        self.assertEqual(self.dev.read_bytes(), before)

    def test_concurrent_unrelated_metadata_does_not_conflict_with_profile_edit(self):
        def rename_description(*args, **kwargs):
            data = read_toml(self.config)
            data["description"] = "new description"
            write_toml(self.config, data)
            return write_toml(*args, **kwargs)

        with patch(
            "hagency_cli.workspace.operations.config_objects.write_toml",
            side_effect=rename_description,
        ):
            self.cli("c", "a", "-P", "dev", "repo:one")
        self.assertEqual(read_toml(self.config)["description"], "new description")
        self.assertEqual(read_toml(self.dev)["skill"]["owner/repo"]["include"], ["one"])

    def test_bare_remove_unions_stored_selector_with_same_source_scan(self):
        # P1-6: stored deleted `group/three` MUST still be removable even when an
        # unselected `other/three` exists in the same source.
        from hagency_cli.workspace.selection_edits import SelectionRules

        write_toml(
            self.dev,
            {"skill": {"owner/repo": {"include": ["group/three"]}}},
        )
        (self.source / "group/three/SKILL.md").unlink()
        (self.source / "group/three").rmdir()
        other_three = self.source / "other/three"
        other_three.mkdir(parents=True)
        (other_three / "SKILL.md").write_text("# unselected sibling")

        self.cli("c", "rm", "-P", "dev", "three")
        self.assertNotIn("owner/repo", read_toml(self.dev).get("skill", {}))

        # SelectionRules.selects respects enabled=False and scan=None wildcard defaults.
        rules_no_scan = SelectionRules("owner/repo", None)
        self.assertFalse(
            rules_no_scan.selects({"enabled": False, "include": ["*"]}, "group/three")
        )
        self.assertTrue(rules_no_scan.selects({}, "group/three"))
        self.assertFalse(
            rules_no_scan.selects({"exclude": ["group/three"]}, "group/three")
        )

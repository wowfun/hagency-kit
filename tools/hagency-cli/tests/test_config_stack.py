import contextlib
import os
import subprocess
import sys
import tomllib
import unittest
from pathlib import Path
from unittest import mock

from typer.testing import CliRunner

from hagency_cli.cli import app
from hagency_cli.files.cleanup.config import configuration_unchanged, load_rules
from hagency_cli.model_proxy.config import load_proxy_configs
from hagency_cli.model_proxy.daemon import service_paths
from hagency_cli.paths import user_config_dir
from hagency_cli.workspace.config import read_toml, write_toml
from hagency_cli.workspace.context import effective_config
from hagency_cli.workspace.discovery import WORKSPACE_CONFIG_REL, resolve_config_stack
from hagency_cli.workspace.errors import WorkspaceError
from tests.support import IsolatedConfig, directory_link


class ConfigStackTests(IsolatedConfig, unittest.TestCase):
    def command(self, *args, code=0):
        result = CliRunner().invoke(app, args, prog_name="hgc", catch_exceptions=False)
        self.assertEqual(result.exit_code, code, result.stderr)
        return result

    def test_global_init_preview_and_checked_force(self):
        path = user_config_dir() / "config.toml"
        self.assertIn("Would initialize", self.command("c", "init", "-g", "-n").stdout)
        self.assertFalse(path.parent.exists())
        self.command("c", "init", "-g")
        path.write_bytes(b"# old\n[tool.foo]\n")
        self.command("c", "init", "-g", code=1)
        self.assertIn(b"old", path.read_bytes())
        self.command("c", "init", "-g", "--force")
        self.assertEqual(path.read_bytes(), b"include = []\n")

    def test_named_workspace_survives_rename_and_duplicate_ids_warn(self):
        first = Path.cwd() / "a/app"
        other = Path.cwd() / "b/app"
        marker = first / "demo/SKILL.md"
        marker.parent.mkdir(parents=True)
        marker.write_bytes(b"demo")
        cfg = first / WORKSPACE_CONFIG_REL / "config.toml"
        write_toml(cfg, {"skill": {"app": {}}})
        write_toml(other / WORKSPACE_CONFIG_REL / "config.toml", {})
        self.command("c", "include", str(first), str(other))
        for command in (("skill", "ls"), ("source", "ls"), ("c", "show")):
            warning = self.command(*command).stderr
            self.assertIn("implicit source 'app'", warning)
            self.assertIn(str(first), warning)
            self.assertIn(str(other), warning)
        self.command("c", "exclude", str(first))
        write_toml(cfg, {"name": "stable", "skill": {"stable": {}}})
        renamed = first.rename(first.with_name("renamed"))
        self.command("c", "include", str(renamed))
        self.assertEqual(self.command("skill", "ls").stdout.strip(), "stable:demo")
        self.command("c", "i", "--copy")
        self.assertEqual(Path(".agents/skills/demo/SKILL.md").read_bytes(), b"demo")

    def test_mount_edits_preserve_text_and_preview_the_selected_scope(self):
        ws = Path.cwd() / "ws"
        shared = Path.cwd() / "shared"
        self.command("c", "init", "-c", str(shared))
        self.command("c", "init", "-r", str(ws))
        self.command("c", "init", "-r", str(ws), "-P", "dev")
        global_path = user_config_dir() / "config.toml"
        base = ws / WORKSPACE_CONFIG_REL / "config.toml"
        profile = base.parent / "profiles/dev/config.toml"
        for scope, path in (
            (["-g"], global_path),
            (["-r", str(ws)], base),
            (["-r", str(ws), "-P", "dev"], profile),
        ):
            with self.subTest(path=path):
                original = (
                    b"include = [] # mounts\n# selections\n[skill]\n# TODO\n\n[tool]\n"
                )
                path.write_bytes(original)
                self.command("c", "include", "absent", *scope, code=1)
                self.command("c", "exclude", str(shared), *scope, code=1)
                preview = self.command("c", "include", str(shared), *scope, "-n")
                self.assertEqual(
                    tomllib.loads(preview.stdout)["include"], [str(shared)]
                )
                self.assertEqual(path.read_bytes(), original)
                self.command("c", "include", str(shared), *scope)
                mounted = path.read_bytes()
                self.assertTrue(mounted.endswith(original.split(b"]", 1)[1]))
                self.assertEqual(
                    tomllib.loads(
                        self.command("c", "exclude", str(shared), *scope, "-n").stdout
                    )["include"],
                    [],
                )
                self.assertEqual(path.read_bytes(), mounted)
                self.command("c", "exclude", str(shared), *scope)
                self.assertEqual(path.read_bytes(), original)
        files = self.command(
            "config", "show", "--files", "-r", str(ws), "-P", "dev"
        ).stdout
        self.assertEqual(
            files.splitlines(), list(map(str, [global_path, base, profile]))
        )
        self.assertNotIn("[tool]", self.command("c", "show", "-g").stdout)
        template = b"# Global selections live here.\n[skill]\n# TODO\n\n[tool]\n"
        global_path.write_bytes(template)
        self.command("c", "include", str(shared))
        self.assertEqual(global_path.read_bytes().split(b"\n", 1)[1], template)
        self.command("c", "exclude", str(shared))
        self.assertEqual(global_path.read_bytes(), b"include = []\n" + template)

    def test_cleanup_uses_mounts_independently_of_business_configuration(self):
        base = Path.cwd() / WORKSPACE_CONFIG_REL
        base.mkdir(parents=True)
        cleanup = (
            b'[[rules]]\nid="clean.local"\nmatch=\'within="cache" & glob="*.tmp"\'\n'
        )
        (base / "cleanup.toml").write_bytes(cleanup)
        Path("cache").mkdir()
        Path("cache/item.tmp").write_bytes(b"keep")
        shared = Path.cwd() / "shared"
        shared.mkdir()
        (shared / "cleanup.toml").write_bytes(
            cleanup.replace(b"clean.local", b"clean.mounted")
        )
        for contents in (
            b"broken=[",
            b'include=["shared","missing"]\nunknown_key=1\n',
            b'include=["missing"]\n',
        ):
            with self.subTest(contents=contents):
                (base / "config.toml").write_bytes(contents)
                self.command("file", "rule", "clean.local")
                self.command("file", "clean", "--rule", "local", "-n")
                self.command("file", "purge", "cache", "-n")
                if b"shared" in contents:
                    self.command("file", "rule", "clean.mounted")
        error = self.command("c", "show", code=1)
        self.assertIn("hgc config exclude", error.stderr)
        self.assertIn(str(base), error.stderr)
        self.command("config", "exclude", "missing", "-c", str(base))
        self.assertTrue(Path("cache/item.tmp").exists())

    def test_invalid_schema_and_unsafe_profile_names(self):
        self.command("config", "init")
        path = Path.cwd() / WORKSPACE_CONFIG_REL / "config.toml"
        for name in ("..", "../escape", "nested/name", r"nested\name", "C:relative"):
            self.assertIn(
                "unsafe profile name",
                self.command("c", "init", "-P", name, code=1).stderr,
            )
        for text, reason in (
            ("top=1", "unknown config fields"),
            ("description=[]", "description must be a string"),
            ("include=[1]", "include must be an array of paths"),
            ("tool=[]", "tool must be a table"),
        ):
            path.write_text(text)
            error = self.command("c", "show", code=1)
            self.assertIn(reason, error.stderr)
            self.assertIn(str(path), error.stderr)

    def test_global_profile_outweighs_local_base(self):
        write_toml(
            user_config_dir() / "profiles/review/config.toml",
            {"description": "global review"},
        )
        write_toml(
            Path.cwd() / WORKSPACE_CONFIG_REL / "config.toml",
            {"description": "local base"},
        )
        self.assertEqual(effective_config().data["description"], "local base")
        self.assertEqual(
            effective_config(profile_name="review").data["description"], "global review"
        )

    def test_global_install_registers_new_source_globally_from_a_workspace(self):
        ws = Path.cwd() / "kit"
        home = Path.cwd() / "home"
        source = Path.cwd() / "collection"
        source.mkdir()
        (source / "SKILL.md").write_bytes(b"collection")
        self.command("c", "init", "-r", str(ws))
        node_file = ws / WORKSPACE_CONFIG_REL / "config.toml"
        original = node_file.read_bytes()
        with contextlib.chdir(ws), mock.patch.object(Path, "home", return_value=home):
            self.command("skill", "add", str(source), "-g")
        self.assertEqual(
            (home / ".agents/skills/collection/SKILL.md").read_bytes(), b"collection"
        )
        self.assertEqual(node_file.read_bytes(), original)
        self.assertEqual(
            read_toml(user_config_dir() / "config.toml")["source"]["collection"][
                "path"
            ],
            str(source),
        )

    def test_first_edit_creates_profile_only_when_publishing(self):
        ws = Path.cwd() / "kit"
        self.command("config", "init", "-r", str(ws))
        node = ws / WORKSPACE_CONFIG_REL
        write_toml(node / "config.toml", {"tool": {"inherited": {}}})
        external = Path.cwd() / "external"
        external.mkdir()
        (external / "SKILL.md").write_bytes(b"demo")
        for name, cmd, section in (
            ("source", ["source", "add", "here", "--path", "."], "source"),
            ("tool", ["tool", "add", "foo"], "tool"),
            ("mask", ["tool", "rm", "inherited"], "tool"),
            ("skill", ["skill", "add", str(external), "-d", str(ws)], "source"),
        ):
            args = [*cmd, "-P", name, "-r", str(ws)]
            self.command(*args, "-n")
            target = node / "profiles" / name / "config.toml"
            self.assertFalse(target.parent.exists())
            self.command(*args)
            self.assertIn(section, read_toml(target))

    def test_one_parse_per_node_including_shared_profile_listing(self):
        from hagency_cli.workspace import config as config_io

        self.command("c", "init")
        for name in ("alpha", "beta"):
            self.command("c", "init", "-P", name)
        for command in (
            ("c", "ls", "--profiles"),
            ("c", "show", "-P", "alpha"),
            ("tool", "add", "x", "-n"),
            ("source", "add", "x", "--path", ".", "-n"),
        ):
            with mock.patch.object(
                config_io, "read_toml_document", wraps=config_io.read_toml_document
            ) as reader:
                self.command(*command)
            paths = [call.args[0] for call in reader.call_args_list]
            self.assertGreaterEqual(len(paths), 2)
            self.assertEqual(len(paths), len(set(paths)), command)

    def test_lock_contention_preserves_original_and_releases_on_process_exit(self):
        from hagency_cli.paths import user_state_dir

        self.command("c", "init")
        path = Path.cwd() / WORKSPACE_CONFIG_REL / "config.toml"
        original = path.read_bytes()
        code = (
            "import sys\nfrom pathlib import Path\nfrom hagency_cli.workspace.config import config_lock\n"
            "with config_lock(Path(sys.argv[1])):\n print('ready', flush=True)\n sys.stdin.read()"
        )
        with subprocess.Popen(
            [sys.executable, "-c", code, str(path)],
            stdin=subprocess.PIPE,
            stdout=subprocess.PIPE,
            text=True,
        ) as child:
            try:
                self.assertEqual(child.stdout.readline().strip(), "ready")
                self.assertIn(
                    "configuration lock is busy",
                    self.command("tool", "add", "test", code=1).stderr,
                )
                self.assertEqual(path.read_bytes(), original)
            finally:
                child.communicate(input="", timeout=10)
        self.command("tool", "add", "test")
        self.assertEqual(
            list(user_state_dir().iterdir()), [user_state_dir() / "config.lock"]
        )

    def test_namespaced_sources_and_existing_linked_checkout(self):
        self.command("c", "init")
        root = Path.cwd()
        base = root / "refs"
        for url, name in (
            ("https://github.com/acme/toolkit", "acme/toolkit"),
            ("git@gitlab.corp:group/sub/toolkit.git", "gitlab/group/sub/toolkit"),
        ):
            self.command(
                "source", "add", url, "--name", name, "--checkout-dir", str(base)
            )
        actual = root / "existing"
        actual.mkdir()
        subprocess.run(["git", "init", "-q", str(actual)], check=True)
        subprocess.run(
            [
                "git",
                "-C",
                str(actual),
                "remote",
                "add",
                "origin",
                "git@gitlab.corp:group/sub/toolkit.git",
            ],
            check=True,
        )
        (actual / "SKILL.md").write_text("demo")
        linked = base / "gitlab/group/sub/toolkit"
        linked.parent.mkdir(parents=True)
        directory_link(linked, actual)
        self.assertIn(
            "gitlab/group/sub/toolkit:.",
            self.command("skill", "ls", "-S", "gitlab/group/sub/toolkit").stdout,
        )
        self.assertEqual(
            effective_config().sources()["acme/toolkit"].path, base / "acme/toolkit"
        )

    def test_ref_lookup_error_redacts_credentials(self):
        from hagency_cli.workspace.sources import advertised_refs

        url = "https://user:private-token@gitlab.corp/team/repo"
        error = subprocess.CalledProcessError(
            128, ["git", "ls-remote", url], stderr=f"failed to fetch {url}"
        )
        with mock.patch(
            "hagency_cli.workspace.sources.run_git_network", side_effect=error
        ):
            with self.assertRaises(WorkspaceError) as failure:
                advertised_refs(url)
        self.assertNotIn("private-token", str(failure.exception))
        self.assertIn("https://gitlab.corp/team/repo", str(failure.exception))
        preview = self.command("source", "add", url, "--checkout-dir", ".", "-n")
        self.assertNotIn("private-token", preview.stdout + preview.stderr)
        self.command("source", "add", url, "--checkout-dir", ".")
        for cmd in (("source", "show", "team/repo"), ("source", "ls")):
            result = self.command(*cmd)
            self.assertNotIn("private-token", result.stdout + result.stderr)

    def test_proxy_stop_can_select_original_layer_tuple_after_mount_changes(self):
        from hagency_cli.commands import service

        ws = Path.cwd() / "ws"
        self.command("c", "init", "-r", str(ws))
        self.command("c", "include", str(ws))
        first = ws / WORKSPACE_CONFIG_REL / "model-proxy.toml"
        second = user_config_dir() / "model-proxy.toml"
        first.touch()
        second.touch()
        original = service.model_proxy_config_files(root=None, config=None)
        self.command("c", "exclude", str(ws))
        first.unlink()
        self.assertEqual(
            service.model_proxy_config_files(root=None, config=None), (second,)
        )
        with mock.patch.object(
            service, "stop_model_proxy", return_value=(True, None)
        ) as stop:
            self.command(
                "service", "model-proxy", "stop", "-c", str(first), "-c", str(second)
            )
            stop.assert_called_once_with(original)

    def test_first_command_initializes_global_but_help_and_completion_do_not(self):
        for args in (("--help",), ("c", "i", "-h"), ("init",), ("profile",), ("p",)):
            self.command(*args, code=0 if args[-1] in ("--help", "-h") else 2)
        result = CliRunner().invoke(
            app,
            [],
            env={
                "_HGC_COMPLETE": "complete_bash",
                "COMP_WORDS": "hgc skill add ",
                "COMP_CWORD": "3",
            },
            prog_name="hgc",
        )
        self.assertEqual(result.exit_code, 0)
        for variable in ("XDG_CONFIG_HOME", "XDG_STATE_HOME"):
            self.assertFalse(Path(os.environ[variable]).exists())
        self.command("c", "ls")
        self.assertEqual(
            (user_config_dir() / "config.toml").read_bytes(), b"include = []\n"
        )

    def test_diamond_last_occurrence_and_cycle_preflight(self):
        # Naming global explicitly must not make bootstrap race the init command.
        self.command("c", "init", "-c", str(user_config_dir()))
        shared = Path.cwd() / "shared"
        left, right = Path.cwd() / "left", Path.cwd() / "right"
        for directory in (shared, left, right):
            self.command("config", "init", "-c", str(directory))
        for directory in (left, right):
            self.command("config", "include", str(shared), "-c", str(directory))
        self.command("c", "include", str(left), str(right))
        self.assertEqual(
            [n.config_dir for n in resolve_config_stack(Path.cwd())],
            [left, shared, right, user_config_dir()],
        )
        original = (shared / "config.toml").read_bytes()
        error = self.command("c", "include", str(right), "-c", str(shared), code=1)
        self.assertIn("config include cycle detected:", error.stderr)
        self.assertEqual((shared / "config.toml").read_bytes(), original)
        write_toml(shared / "config.toml", {"include": [str(left)]})
        with self.assertRaisesRegex(WorkspaceError, "config include cycle detected:"):
            resolve_config_stack(Path.cwd())
        self.command("c", "exclude", str(left), "-c", str(shared))
        self.command("c", "exclude", str(right))
        self.assertEqual(
            read_toml(user_config_dir() / "config.toml")["include"], [str(left)]
        )

    def test_declaring_anchors_and_profile_overrides(self):
        ws = Path.cwd() / "kit"
        local = Path.cwd() / "consumer"
        base = ws / WORKSPACE_CONFIG_REL
        overlay = local / WORKSPACE_CONFIG_REL
        write_toml(
            base / "config.toml",
            {
                "defaults": {"checkout_dir": "old"},
                "source": {
                    "owner/repo": {"remote": {"url": "./origin", "ref": "one"}},
                    "local": {"path": "lib"},
                    "owner/from-git": {"remote": {"url": "./git"}},
                    "owner/to-git": {"path": "discarded"},
                },
                "skill": {"kit": {"include": ["skills/one"]}, "local": {}},
                "tool": {"demo": {"install": ["uv"], "version_args": ["-V"]}},
            },
        )
        write_toml(user_config_dir() / "config.toml", {"include": [str(ws)]})
        write_toml(
            overlay / "config.toml",
            {
                "defaults": {"checkout_dir": "checkouts"},
                "source": {
                    "owner/repo": {"remote": {"ref": "two"}},
                    "workspace": {"path": "."},
                    "owner/from-git": {"path": "new-local"},
                    "owner/to-git": {"remote": {"url": "./new-git"}},
                },
                "tool": {"demo": {"enabled": False}},
            },
        )
        extra = local / "extra"
        write_toml(extra / "config.toml", {"source": {"additional": {"path": "."}}})
        write_toml(
            overlay / "profiles/dev/config.toml",
            {
                "include": ["extra"],
                "source": {"consumer": {"enabled": False}},
                "skill": {"kit": {"exclude": ["old"]}, "local": {"enabled": False}},
                "tool": {"demo": {"enabled": True, "version_args": ["--version"]}},
            },
        )
        config = effective_config(local, profile_name="dev")
        sources = config.sources()
        self.assertNotIn("consumer", sources)
        self.assertEqual(sources["kit"].path, ws)
        self.assertEqual(sources["workspace"].path, local)
        self.assertEqual(sources["additional"].path, extra)
        self.assertEqual(sources["local"].path, ws / "lib")
        self.assertIsNone(sources["owner/from-git"].remote)
        self.assertEqual(sources["owner/from-git"].path, local / "new-local")
        self.assertEqual(sources["owner/to-git"].path, local / "checkouts/owner/to-git")
        self.assertEqual(sources["owner/repo"].path, local / "checkouts/owner/repo")
        self.assertEqual(sources["owner/repo"].remote.url, str(ws / "origin"))
        self.assertEqual(sources["owner/repo"].remote.ref, "two")
        self.assertEqual(config.data["skill"], {"kit": {"exclude": ["old"]}})
        self.assertEqual(
            config.data["tool"]["demo"],
            {"enabled": True, "install": ["uv"], "version_args": ["--version"]},
        )

    def test_writes_do_not_edit_included_sources_and_apply_uses_merged_selections(self):
        ws = Path.cwd() / "shared-kit"
        node = ws / WORKSPACE_CONFIG_REL
        marker = ws / "skills/demo/SKILL.md"
        marker.parent.mkdir(parents=True)
        marker.write_bytes(b"demo\n")
        write_toml(
            node / "config.toml", {"skill": {"shared-kit": {}}, "tool": {"demo": {}}}
        )
        original = (node / "config.toml").read_bytes()
        with contextlib.chdir(ws):
            self.command("c", "include", ".")
        self.command("tool", "rm", "demo")
        self.assertEqual(
            read_toml(user_config_dir() / "config.toml")["tool"]["demo"],
            {"enabled": False},
        )
        self.command("skill", "add", str(marker.parent), "--dry-run")
        self.command("config", "apply", "--copy")
        self.assertEqual(Path(".agents/skills/demo/SKILL.md").read_bytes(), b"demo\n")
        self.assertEqual((node / "config.toml").read_bytes(), original)
        self.assertIn(
            "shared-kit", tomllib.loads(self.command("config", "show").stdout)["source"]
        )

    def test_cleanup_stack_tracks_missing_layers_and_anchor(self):
        ws = Path.cwd() / "kit"
        base = ws / WORKSPACE_CONFIG_REL
        write_toml(base / "config.toml", {})
        write_toml(user_config_dir() / "config.toml", {"include": [str(ws)]})
        write_toml(base / "profiles/dev/config.toml", {})
        (base / "cleanup.toml").write_bytes(
            b'[[rules]]\nid="clean.demo"\nmatch=\'within="cache" & glob="*.tmp"\'\n'
        )
        (user_config_dir() / "cleanup.toml").write_bytes(
            b'[[rules]]\nid="clean.demo"\nmin_age_days=12\n'
        )
        snapshot = load_rules(profile_name="dev")
        rule = next(r for r in snapshot.rules if r.id == "clean.demo")
        from hagency_cli.files.cleanup.conditions import entries

        self.assertEqual(entries(rule.match)[0].root, ws / "cache")
        self.assertEqual(rule.min_age_days, 12)
        missing = base / "profiles/dev/cleanup.toml"
        self.assertIn((missing, None), snapshot.files)
        self.assertTrue(configuration_unchanged(snapshot))
        missing.touch()
        self.assertFalse(configuration_unchanged(snapshot))

    def test_old_root_files_and_profiles_do_not_participate_in_discovery(self):
        for name in (
            "hagency-config.toml",
            "hagency-cleanup.toml",
            "hagency-model-proxy.toml",
        ):
            Path(name).write_bytes(b"invalid TOML [")
        write_toml(Path("profiles/dev/config.toml"), {"description": "old directory"})
        self.assertEqual(self.command("c", "ls", "--profiles").stdout, "")
        self.assertEqual(resolve_config_stack(Path.cwd())[0].kind, "global")
        self.assertEqual(
            len(load_rules().files), 2
        )  # Packaged rules and the global candidate.
        self.assertIn(
            "no model-proxy.toml",
            self.command("service", "model-proxy", "start", code=1).stderr,
        )

    def test_inherited_profile_edits_land_in_local_profile(self):
        shared = Path("shared").resolve()
        local = Path("local").resolve()
        write_toml(
            shared / WORKSPACE_CONFIG_REL / "profiles/dev/config.toml",
            {
                "tool": {"demo": {"install": ["uv"]}},
                "source": {"catalog": {"path": "."}},
            },
        )
        self.command("c", "include", str(shared))
        self.command("c", "init", "-r", str(local))
        local_profile = local / WORKSPACE_CONFIG_REL / "profiles/dev/config.toml"
        with contextlib.chdir(local):
            self.command("tool", "rm", "demo", "-P", "dev")
            self.command("source", "add", "mine", "--path", ".", "-P", "dev")
            self.assertEqual(
                effective_config(profile_name="dev").sources()["mine"].path, local
            )
            self.assertNotIn("mine", effective_config().sources())
            self.assertEqual(
                read_toml(local_profile)["tool"], {"demo": {"enabled": False}}
            )
            self.command(
                "source", "add", "invalid", "--path", ".", "-r", ".", "-g", code=2
            )

    def test_proxy_stack_replaces_providers_and_keeps_hook_and_environment_origin(self):
        ws = Path.cwd() / "kit"
        base = ws / WORKSPACE_CONFIG_REL
        profile = base / "profiles/dev"
        profile.mkdir(parents=True)
        (ws / ".env").write_bytes(b"KEY=workspace\nINHERITED=workspace\n")
        (base / ".env").write_bytes(b"KEY=node\n")
        (profile / ".env").write_bytes(b"KEY=profile\n")
        low, high = base / "model-proxy.toml", profile / "model-proxy.toml"
        low.write_bytes(
            b'version=1\ndefault_provider="a"\n[providers.a]\nadapter="openai"\nhook="a.py"\n[providers.b]\nadapter="openai"\nhook="obsolete.py"\n'
        )
        high.write_bytes(
            b'debug=true\ndefault_provider="b"\n[providers.b]\nadapter="openai"\n'
        )
        config = load_proxy_configs((low, high), environ={"INHERITED": "process"})
        self.assertEqual(config.default_provider, "b")
        self.assertTrue(config.debug)
        self.assertEqual(config.providers["a"].hooks_dir, base / "hooks")
        self.assertEqual(config.providers["a"].env["KEY"], "node")
        self.assertIsNone(config.providers["b"].hook)
        self.assertEqual(config.providers["b"].env["KEY"], "profile")
        self.assertEqual(config.providers["b"].env["INHERITED"], "process")
        self.assertNotEqual(service_paths((low, high)), service_paths((high, low)))

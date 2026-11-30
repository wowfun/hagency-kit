from __future__ import annotations

import ast
import contextlib
import io
import json
import os
import subprocess
import sys
import tempfile
import unittest
from pathlib import Path
from types import SimpleNamespace
from unittest import mock

from typer.main import get_command

from hagency_cli import cli
from hagency_cli.commands import file as file_commands
from hagency_cli.commands.shared import CommandGroup, get_command_set
from hagency_cli.files.sync.models import SyncDirection
from hagency_cli.workspace.discovery import init_workspace
from hagency_cli.workspace.errors import WorkspaceError
from hagency_cli.workspace.git import run
from hagency_cli.workspace.operations.profiles import (
    add_profile,
    apply_profile_to_directory,
)
from hagency_cli.workspace.operations.skills import add_skills
from hagency_cli.workspace.operations.sources import add_source

PACKAGE = Path(cli.__file__).parent


def imported_modules(path: Path, tree: ast.AST) -> set[str]:
    """Resolve both absolute and relative imports for the dependency checks."""
    package = ("hagency_cli", *path.relative_to(PACKAGE).parent.parts)
    imported = set()
    for node in ast.walk(tree):
        if isinstance(node, ast.Import):
            imported.update(alias.name for alias in node.names)
        elif isinstance(node, ast.ImportFrom):
            parent = package[: len(package) - node.level + 1] if node.level else ()
            module = ".".join(
                (*parent, *((node.module or "").split(".") if node.module else ()))
            )
            imported.add(module)
            imported.update(f"{module}.{alias.name}" for alias in node.names)
    return imported


class ArchitectureTests(unittest.TestCase):
    def test_subprocess_output_is_captured_and_forwarded_only_through_progress(self):
        code = "import sys; print('output'); print('diagnostic', file=sys.stderr)"
        events = []
        result = run([sys.executable, "-c", code], progress=events.append)
        self.assertEqual(result.stdout, "output\n")
        self.assertEqual(result.stderr, "diagnostic\n")
        self.assertIn(
            ("output", False), [(event.message, event.error) for event in events]
        )
        self.assertIn(
            ("diagnostic", True), [(event.message, event.error) for event in events]
        )
        self.assertTrue(all(event.severity is None for event in events))
        with self.assertRaises(subprocess.CalledProcessError) as error:
            run([sys.executable, "-c", code + "; sys.exit(1)"])
        self.assertEqual(error.exception.stderr, "diagnostic\n")

    def test_business_packages_do_not_depend_on_terminal_or_commands(self):
        for package in ("kernel", "workspace", "files"):
            for path in (PACKAGE / package).rglob("*.py"):
                with self.subTest(path=path.relative_to(PACKAGE)):
                    tree = ast.parse(path.read_text(encoding="utf-8"))
                    imports = imported_modules(path, tree)
                    for node in ast.walk(tree):
                        if isinstance(node, ast.Call):
                            if isinstance(node.func, ast.Name):
                                self.assertNotIn(
                                    node.func.id, {"print", "SystemExit", "__import__"}
                                )
                            elif isinstance(node.func, ast.Attribute):
                                self.assertNotIn(
                                    ast.unparse(node.func),
                                    {"sys.exit", "rich.print", "typer.echo"},
                                )
                    forbidden_prefixes = (
                        "typer",
                        "questionary",
                        "rich",
                        "importlib",
                        "hagency_cli.commands",
                        "hagency_cli.cli",
                        "hagency_cli.app",
                        "hagency_cli.builtin",
                        *(
                            (
                                "hagency_cli.workspace",
                                "hagency_cli.files",
                                "hagency_cli.model_proxy",
                            )
                            if package == "kernel"
                            else ()
                        ),
                    )
                    for name in imports:
                        self.assertFalse(
                            name.startswith(forbidden_prefixes),
                            name,
                        )

    def test_builtin_plugins_do_not_import_each_other(self):
        for path in (PACKAGE / "builtin").glob("*.py"):
            if path.name == "__init__.py":
                continue
            with self.subTest(plugin=path.name):
                tree = ast.parse(path.read_text(encoding="utf-8"))
                imports = imported_modules(path, tree)
                for name in imports:
                    self.assertFalse(
                        name.startswith(
                            (
                                "hagency_cli.builtin",
                                "hagency_cli.app",
                                "hagency_cli.cli",
                            )
                        ),
                        (path.name, name),
                    )

    def test_workspace_dependencies_flow_from_profiles_to_skills_to_sources(self):
        for name, forbidden in (
            ("sources", {"skills", "profiles", "operations"}),
            ("skills", {"profiles", "operations"}),
            ("profiles", {"operations"}),
        ):
            tree = ast.parse((PACKAGE / "workspace" / f"{name}.py").read_text())
            imports = imported_modules(PACKAGE / "workspace" / f"{name}.py", tree)
            for dependency in forbidden:
                self.assertFalse(
                    any(
                        module.startswith(f"hagency_cli.workspace.{dependency}")
                        for module in imports
                    ),
                    (name, imports),
                )
        for rel_path in (
            Path("workspace/operations/sources.py"),
            Path("workspace/operations/skills.py"),
            Path("commands/source.py"),
            Path("commands/skill.py"),
        ):
            target = PACKAGE / rel_path
            imports = imported_modules(
                target, ast.parse(target.read_text(encoding="utf-8"))
            )
            self.assertFalse(
                any(
                    module.startswith(
                        (
                            "hagency_cli.workspace.profiles",
                            "hagency_cli.workspace.operations.profiles",
                            "hagency_cli.commands.profile",
                        )
                    )
                    for module in imports
                ),
                (rel_path, imports),
            )

    def test_business_import_graph_has_no_cycles(self):
        class RuntimeImports(ast.NodeTransformer):
            def visit_If(self, node):
                if isinstance(node.test, ast.Name) and node.test.id == "TYPE_CHECKING":
                    return [self.visit(child) for child in node.orelse]
                return self.generic_visit(node)

        graph = {}
        for path in [
            p
            for package in ("kernel", "workspace", "files")
            for p in (PACKAGE / package).rglob("*.py")
        ]:
            parts = path.relative_to(PACKAGE.parent).with_suffix("").parts
            name = ".".join(parts[:-1] if parts[-1] == "__init__" else parts)
            graph[name] = imported_modules(
                path, RuntimeImports().visit(ast.parse(path.read_text()))
            )
        visited = set()

        def visit(name, trail):
            self.assertNotIn(name, trail, " -> ".join((*trail, name)))
            if name in visited:
                return
            for dependency in graph[name] & graph.keys():
                visit(dependency, (*trail, name))
            visited.add(name)

        for name in graph:
            visit(name, ())

    def test_normal_commands_and_help_do_not_load_optional_runtime_modules(self):
        code = """
import contextlib, io, json, sys
from pathlib import Path
from unittest import mock
class RejectRuntimeImports:
    def find_spec(self, fullname, path=None, target=None):
        for prefix in ('aiohttp', 'paramiko', 'questionary',
                       'hagency_cli.model_proxy.server'):
            if fullname == prefix or fullname.startswith(prefix + '.'):
                raise AssertionError('help imported runtime module: ' + fullname)
        return None
sys.meta_path.insert(0, RejectRuntimeImports())
from hagency_cli.cli import app, main
from typer.main import get_command
def paths(command, prefix=()):
    assert (command.help or '').strip(), ('missing command description', prefix)
    yield prefix
    for name, child in getattr(command, 'commands', {}).items():
        yield from paths(child, (*prefix, name))
command_paths = list(paths(get_command(app)))
for invalid_config in (False, True):
    if invalid_config:
        Path('hagency-config.toml').write_text('invalid = [')
        Path('hagency-model-proxy.toml').write_text('invalid = [')
        Path('.vscode').mkdir()
        Path('.vscode/sftp.json').write_text('{invalid')
    before = {str(p): p.read_bytes() if p.is_file() else None
              for p in Path('.').rglob('*')}
    with (
        mock.patch('subprocess.Popen', side_effect=AssertionError('spawned a process')),
        mock.patch('socket.socket', side_effect=AssertionError('opened a socket')),
        mock.patch('builtins.input', side_effect=AssertionError('prompted for input')),
        mock.patch('hagency_cli.workspace.discovery.resolve_workspace_root',
                   side_effect=AssertionError('resolved a workspace')),
        mock.patch('hagency_cli.workspace.context.resolve_workspace_root',
                   side_effect=AssertionError('resolved a workspace')),
        mock.patch('hagency_cli.workspace.operations.skills.resolve_workspace_root',
                   side_effect=AssertionError('resolved a workspace')),
        mock.patch('hagency_cli.commands.completion.resolve_workspace_root',
                   side_effect=AssertionError('resolved a workspace')),
    ):
        for path in command_paths:
            for flag in ('-h', '--help'):
                stdout, stderr = io.StringIO(), io.StringIO()
                with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                    try:
                        main([*path, flag])
                    except SystemExit as error:
                        assert error.code == 0, (path, stderr.getvalue())
                    else:
                        raise AssertionError(('help did not exit', path))
                assert stderr.getvalue() == '', (path, stderr.getvalue())
                assert stdout.getvalue().startswith('Usage: hgc'), path
                assert '-h, --help' in stdout.getvalue(), path
    after = {str(p): p.read_bytes() if p.is_file() else None
             for p in Path('.').rglob('*')}
    assert before == after, 'help changed files'
print(json.dumps(sorted(sys.modules)))
"""
        with tempfile.TemporaryDirectory() as directory:
            result = subprocess.run(
                [sys.executable, "-c", code],
                cwd=directory,
                env={**os.environ, "PYTHONPATH": str(PACKAGE.parent)},
                check=True,
                capture_output=True,
                text=True,
            )
        loaded = json.loads(result.stdout)
        for prefix in (
            "aiohttp",
            "paramiko",
            "questionary",
            "hagency_cli.model_proxy.server",
        ):
            self.assertFalse(
                any(name == prefix or name.startswith(prefix + ".") for name in loaded),
                prefix,
            )

    def test_workspace_operation_returns_a_result_and_is_silent_without_progress(self):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            stdout, stderr = io.StringIO(), io.StringIO()
            with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                result = init_workspace(None, root, force=False, dry_run=False)
            self.assertEqual(result, root)
            self.assertTrue((result / "hagency-config.toml").is_file())
            self.assertEqual((stdout.getvalue(), stderr.getvalue()), ("", ""))

    def test_source_skill_and_profile_success_and_failure_are_silent_without_progress(
        self,
    ):
        with tempfile.TemporaryDirectory() as directory:
            root = Path(directory)
            source = root / "source"
            (source / "demo").mkdir(parents=True)
            (source / "demo/SKILL.md").write_text("fixture")
            stdout, stderr = io.StringIO(), io.StringIO()
            with contextlib.redirect_stdout(stdout), contextlib.redirect_stderr(stderr):
                init_workspace(None, root, force=False, dry_run=False)
                name = add_source(
                    source_value="local",
                    name_value=None,
                    url_value=None,
                    path_value=str(source),
                    ref_value=None,
                    remote_name=None,
                    sync=False,
                    root_value=str(root),
                    dry_run=False,
                )
                skill_report = add_skills(
                    skill="local:demo",
                    cwd=root,
                    root_value=str(root),
                    skills_path=str(root / "skills"),
                )
                profile = add_profile(
                    name="profile",
                    description=None,
                    add_skill="local:demo",
                    include=None,
                    exclude=None,
                    root_value=str(root),
                    checkout_dir=None,
                    dry_run=False,
                )
                links = apply_profile_to_directory(
                    name="profile",
                    cwd=root,
                    skills_path=str(root / "profile-copy"),
                    skills_root=None,
                    copy=True,
                    link_mode=None,
                    root_value=str(root),
                    checkout_dir=None,
                    dry_run=False,
                )
                with self.assertRaises(WorkspaceError):
                    add_skills(skill="unknown", cwd=root, root_value=str(root))
            self.assertEqual(name, "local")
            self.assertEqual(profile["name"], "profile")
            self.assertEqual(len(skill_report.selected), 1)
            self.assertEqual(len(links), 1)
            self.assertEqual(
                (root / "profile-copy/demo/SKILL.md").read_text(), "fixture"
            )
            self.assertEqual((stdout.getvalue(), stderr.getvalue()), ("", ""))

    def test_profile_operation_uses_explicit_cwd_for_roots_and_destinations(self):
        with tempfile.TemporaryDirectory() as directory:
            base = Path(directory)
            root = base / "kit"
            invocation_cwd = root / "consumer"
            other_cwd = base / "other"
            invocation_cwd.mkdir(parents=True)
            other_cwd.mkdir()
            init_workspace(None, root, force=False, dry_run=False)
            source = root / "skills/demo"
            source.mkdir(parents=True)
            (source / "SKILL.md").write_text("fixture", encoding="utf-8")
            profile = root / "profiles/demo/config.toml"
            profile.parent.mkdir(parents=True)
            profile.write_text(
                '[skill.workspace]\ninclude = ["skills/demo"]\n', encoding="utf-8"
            )

            for root_value, skills_path, skills_root, destination in (
                (None, None, None, invocation_cwd / ".agents/skills"),
                ("..", "custom/skills", None, invocation_cwd / "custom/skills"),
                ("..", None, "project", invocation_cwd / "project/.agents/skills"),
            ):
                with self.subTest(destination=destination):
                    with mock.patch.object(Path, "cwd", return_value=other_cwd):
                        links = apply_profile_to_directory(
                            name="demo",
                            cwd=invocation_cwd,
                            root_value=root_value,
                            skills_path=skills_path,
                            skills_root=skills_root,
                            copy=True,
                            link_mode=None,
                            checkout_dir=None,
                            dry_run=False,
                        )
                    self.assertEqual(len(links), 1)
                    self.assertEqual(
                        (destination / "demo/SKILL.md").read_text(), "fixture"
                    )
            self.assertFalse((other_cwd / ".agents").exists())
            self.assertFalse((root / ".agents").exists())


class CommandTreeTests(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)

    def run_main(self, *args, expected=0):
        stdout, stderr = io.StringIO(), io.StringIO()
        code = 0
        with (
            contextlib.chdir(self.root),
            contextlib.redirect_stdout(stdout),
            contextlib.redirect_stderr(stderr),
        ):
            try:
                cli.main(args)
            except SystemExit as error:
                code = error.code
        self.assertEqual(code, expected, stderr.getvalue())
        return stdout.getvalue(), stderr.getvalue()

    def test_public_tree_and_convenience_aliases(self):
        command = get_command(cli.app)
        self.assertEqual(
            set(command.commands),
            {
                "init",
                "ln",
                "source",
                "s",
                "skill",
                "tool",
                "profile",
                "p",
                "file",
                "service",
            },
        )
        expected = {
            "source": {"list", "ls", "show", "add", "a", "remove", "rm", "sync"},
            "tool": {
                "list",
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
            "skill": {"list", "ls", "add", "install", "a", "i"},
            "profile": {
                "list",
                "ls",
                "show",
                "add",
                "update",
                "u",
                "remove",
                "rm",
                "apply",
                "install",
                "a",
                "i",
            },
            "file": {
                "init",
                "push",
                "pull",
                "sync",
                "pack",
                "apply",
                "rule",
                "purge",
                "clean",
            },
            "service": {"model-proxy"},
        }
        for name, commands in expected.items():
            self.assertEqual(set(command.commands[name].commands), commands)
            self.run_main(name, "--help")
        self.assertEqual(
            set(command.commands["service"].commands["model-proxy"].commands),
            {"start", "stop", "restart"},
        )
        self.assertEqual(set(command.commands["s"].commands), expected["source"])
        self.assertEqual(set(command.commands["p"].commands), expected["profile"])

    def test_help_alias_map_matches_registered_callbacks_and_groups(self):
        found_aliases = {}
        visited = set()

        def inspect_app(app, group=None):
            if id(app) in visited:
                return
            visited.add(id(app))
            aliases = CommandGroup.aliases_for(group)
            registrations = [
                (item.name, item.callback) for item in app.registered_commands
            ] + [(item.name, item.typer_instance) for item in app.registered_groups]
            targets = dict(registrations)
            names_by_target = {}
            for name, target in registrations:
                names_by_target.setdefault(target, []).append(name)
            for names in names_by_target.values():
                canonical_names = {aliases.get(name, name) for name in names}
                self.assertEqual(len(canonical_names), 1, names)
                canonical = canonical_names.pop()
                self.assertIn(canonical, targets)
                seen = found_aliases.setdefault(group, {})
                seen.update((name, canonical) for name in names if name != canonical)

            # A matching spelling alone must never collapse distinct commands.
            for alias, canonical in aliases.items():
                if alias in targets and canonical in targets:
                    self.assertIs(targets[alias], targets[canonical], alias)
            for item in app.registered_groups:
                inspect_app(item.typer_instance, item.name)

        inspect_app(cli.app)
        commands = get_command_set()
        expected_aliases = {
            group: commands.aliases_for(group)
            for group in (None, *(item.name for item in commands))
            if commands.aliases_for(group)
        }
        actual_aliases = {
            group: pairs for group, pairs in found_aliases.items() if pairs
        }
        self.assertEqual(actual_aliases, expected_aliases)

    def test_alias_help_matches_full_names_and_lists_aliases_together(self):
        def paths(command, prefix=(), canonical=()):
            yield prefix, canonical
            aliases = CommandGroup.aliases_for(canonical[-1] if canonical else None)
            for name, child in getattr(command, "commands", {}).items():
                yield from paths(
                    child, (*prefix, name), (*canonical, aliases.get(name, name))
                )

        command = get_command(cli.app)
        for path, canonical in paths(command):
            if canonical == path:
                continue
            with self.subTest(path=path):
                stdout, stderr = self.run_main(*path, "--help")
                full, full_stderr = self.run_main(*canonical, "--help")
                self.assertEqual((stderr, full_stderr), ("", ""))
                # The invoked spelling appears in Usage; all operational help is shared.
                self.assertEqual(stdout.split("\n\n", 1)[1], full.split("\n\n", 1)[1])

        for path in ((), ("source",), ("skill",), ("profile",), ("tool",)):
            with self.subTest(group=path):
                stdout, _stderr = self.run_main(*path, "--help")
                command_list = stdout.split("Commands:\n", 1)[1]
                self.assertNotIn("Alias for", command_list)
                group = command.commands[path[0]] if path else command
                aliases = CommandGroup.aliases_for(path[-1] if path else None)
                for canonical in dict.fromkeys(aliases.values()):
                    names = [canonical] + [
                        alias
                        for alias, target in aliases.items()
                        if target == canonical and alias in group.commands
                    ]
                    if len(names) == 1:
                        continue
                    self.assertIn(", ".join(names), command_list)
                    for alias in names[1:]:
                        self.assertFalse(
                            any(
                                line.startswith(f"  {alias} ")
                                for line in command_list.splitlines()
                            )
                        )

    def test_help_explains_operation_boundaries(self):
        cases = {
            (): (
                "https://github.com/wowfun/hagency-kit/tree/main/tools/hagency-cli/docs",
            ),
            ("init",): ("replaces the entire config", "--force", "--dry-run"),
            ("source", "sync"): ("1-based", "local-only commits", "without fetching"),
            ("source", "remove"): ("keep its checkout", "retain their references"),
            ("skill", "add"): ("./.agents/skills", "without network access or writes"),
            ("profile", "apply"): (
                "./.agents/skills",
                "--with-tools",
                "links may be retargeted",
            ),
            ("tool", "list"): ("--strict", "Exit 1", "version command", "--no-probe"),
            ("file", "push"): ("Destination-only", "--delete", "Connect and compare"),
            ("file", "pull"): ("Local-only", "--delete", "Connect and compare"),
            ("file", "sync"): (
                "without deleting",
                "exact timestamp tie",
                "Connect and compare",
            ),
            ("file", "pack"): ("offline ZIP", "deletion markers", "creates no ZIP"),
            ("file", "apply"): (
                "before writing",
                "removes extra paths",
                "marked for deletion",
            ),
            ("file", "purge"): (
                "Permanently delete",
                "previews unless --yes",
                "skip both deletion prompts",
            ),
            ("file", "clean"): (
                "Permanently remove",
                "previews unless --yes",
                "skip both deletion prompts",
            ),
            ("service", "model-proxy", "start"): (
                "Loopback IP",
                "same config path",
                "full request and response bodies",
            ),
            ("service", "model-proxy", "restart"): (
                "Repeat custom",
                "old worker remains stopped",
            ),
        }
        for path in (
            ("skill", "list"),
            ("source", "list"),
            ("profile", "list"),
            ("service", "model-proxy", "stop"),
            ("tool", "list"),
        ):
            cases[path] = (
                *cases.get(path, ()),
                "current directory",
                "editable checkout",
            )
        for path, phrases in cases.items():
            with self.subTest(path=path):
                stdout, stderr = self.run_main(*path, "--help")
                self.assertEqual(stderr, "")
                normalized = " ".join(stdout.split())
                for phrase in phrases:
                    self.assertIn(phrase, normalized)

    def test_old_entrypoints_are_rejected(self):
        cases = [
            (name,)
            for name in ("sync", "space", "serve", "push", "pull", "l2r", "r2l", "both")
        ]
        cases += [
            ("file", name)
            for name in ("l2r", "r2l", "both", "local-to-remote", "remote-to-local")
        ]
        cases += [(name, "init") for name in ("profile", "p")]
        cases += [
            ("service", "model-proxy", action, "--model-proxy")
            for action in ("start", "stop", "restart")
        ]
        cases += [("sync", "--help"), ("serve", "start"), ("service", "start")]
        cases += [("file", "push", "--exclude", "a", "b", "host:/remote")]
        cases += [
            ("file", "sync", option)
            for option in ("--delete", "--update", "--git-changed")
        ]
        for args in cases:
            with self.subTest(args=args):
                self.run_main(*args, expected=2)

    def test_main_preserves_remote_before_and_after_identity_and_exclude(self):
        directions = {
            "push": SyncDirection.LOCAL_TO_REMOTE,
            "pull": SyncDirection.REMOTE_TO_LOCAL,
            "sync": SyncDirection.BOTH,
        }
        for command, direction in directions.items():
            for endpoint in (
                "dev@host:/srv/project",
                "host:C:/Projects/ws",
                "[2001:db8::1]:/srv/project",
            ):
                for options in (
                    ("-i", "key", "--exclude", "*.tmp", "--exclude", "cache/"),
                    ("--identity=key", "--exclude=*.tmp", "--exclude=cache/"),
                ):
                    for args in ((endpoint, *options), (*options, endpoint)):
                        with (
                            self.subTest(command=command, args=args),
                            mock.patch.object(
                                file_commands,
                                "sync_workspace_files",
                                return_value=SimpleNamespace(actions=()),
                            ) as sync,
                        ):
                            self.run_main("file", command, *args, "--dry-run")
                            sync.assert_called_once()
                            self.assertEqual(
                                sync.call_args.args, (self.root, direction)
                            )
                            self.assertEqual(
                                sync.call_args.kwargs["remote_endpoint"], endpoint
                            )
                            self.assertEqual(
                                sync.call_args.kwargs["identity"], self.root / "key"
                            )
                            self.assertEqual(
                                sync.call_args.kwargs["exclude"], ["*.tmp", "cache/"]
                            )

    def test_legacy_multi_values_are_limited_to_profile_mutations(self):
        suffix = [
            "content",
            "-AS",
            "workspace",
            "-i",
            "one",
            "two",
            "--exclude=old",
            "draft",
        ]
        expanded = [
            "content",
            "-AS",
            "workspace",
            "-i",
            "one",
            "-i",
            "two",
            "--exclude=old",
            "--exclude",
            "draft",
        ]
        for group in ("profile", "p"):
            for action in ("add", "a", "update", "u"):
                self.assertEqual(
                    cli.normalize_legacy_multi_value_options([group, action, *suffix]),
                    [group, action, *expanded],
                )
        for prefix in (
            ["file", "push"],
            ["file", "pull"],
            ["file", "sync"],
            ["skill", "add"],
            ["profile", "apply"],
        ):
            args = [*prefix, "--exclude", "*.tmp", "host:/remote"]
            self.assertEqual(cli.normalize_legacy_multi_value_options(args), args)

"""Workspace and profile tool declarations and local command probes."""

from __future__ import annotations

import os
import re
import shutil
import sys
from collections.abc import Collection, Iterable
from dataclasses import dataclass, replace
from pathlib import Path

from packaging.requirements import InvalidRequirement, Requirement
from packaging.specifiers import InvalidSpecifier, SpecifierSet
from packaging.version import InvalidVersion, Version

from hagency_cli.kernel.capabilities import (
    SERVICE_TOOL_INSTALLERS,
    ToolInstallerRegistry,
)
from hagency_cli.kernel.services import active_services
from hagency_cli.workspace.config import (
    NodeDocuments,
    preview_config_edit,
    render_toml,
    write_toml,
)
from hagency_cli.workspace.context import effective_config
from hagency_cli.workspace.discovery import (
    resolve_config_stack,
    resolve_profile_stack,
    resolve_writable_node,
)
from hagency_cli.workspace.errors import WorkspaceError, fail
from hagency_cli.workspace.tool_process import process

LANGUAGE_METHODS = {"pnpm", "npm", "uv"}
METHODS = LANGUAGE_METHODS | {"winget", "brew", "apt", "dnf", "pacman"}
IDENTIFIER = re.compile(r"[A-Za-z0-9][A-Za-z0-9._+-]*")
VERSION_TOKEN = re.compile(
    r"(?<![A-Za-z0-9])v?(\d+(?:\.\d+)+(?:-?(?:alpha|beta|rc|a|b)\.?\d+)?)",
    re.IGNORECASE,
)


def _declarable_methods() -> frozenset[str]:
    installers = active_services().get(SERVICE_TOOL_INSTALLERS)
    if not isinstance(installers, ToolInstallerRegistry):
        fail("no tool installers registered")
    return installers.declarable_methods()


def system_methods() -> tuple[str, ...]:
    if os.name == "nt":
        return ("winget",)
    if sys.platform == "darwin":
        return ("brew",)
    return ("apt", "dnf", "pacman")


def version_range(value: str) -> SpecifierSet:
    if not value or value == "*":
        return SpecifierSet()
    try:
        return SpecifierSet("==" + value if value[0].isdigit() else value)
    except InvalidSpecifier:
        fail(f"invalid tool version range: {value!r}")


def upstream_version(text: str) -> Version | None:
    # Debian/RPM package versions may start with an epoch (7:6.1.1).
    line = text.strip().splitlines()[:1]
    if line:
        for word in line[0].split():
            candidate = re.sub(r"^\d+:", "", word.strip("(),;"))
            try:
                return Version(candidate)
            except InvalidVersion:
                # FFmpeg and native packages can append distributor build labels.
                match = VERSION_TOKEN.match(candidate)
                if match:
                    return Version(match[1])
    return None


@dataclass(frozen=True)
class Tool:
    name: str
    command: str
    package: str
    version: str
    methods: tuple[str, ...]
    version_args: tuple[str, ...]
    install_args: tuple[str, ...]
    extras: frozenset[str]
    post_install_args: tuple[str, ...] = ()
    depends_on: tuple[str, ...] = ()

    def accepts(self, version: Version) -> bool:
        return version_range(self.version).contains(version, prereleases=True)


def _table(doc: dict) -> dict:
    table = doc.get("tool", {})
    if not isinstance(table, dict):
        fail("tool must be a table of named tool entries")
    for name, entry in table.items():
        if not IDENTIFIER.fullmatch(name) or not isinstance(entry, dict):
            fail(f"invalid tool entry: {name!r}")
    return table


def _merged_entries(layers) -> dict[str, dict]:
    merged = {}
    for layer in layers:
        for name, entry in _table(layer).items():
            merged.setdefault(name, {}).update(entry)
    return merged


def _validate_dependency_cycles(dependencies: dict[str, tuple[str, ...]]) -> None:
    state: dict[str, int] = {}
    trail: list[str] = []

    def visit(name: str) -> None:
        current = state.get(name, 0)
        if current == 1:
            cycle = (*trail[trail.index(name) :], name)
            fail("tool dependency cycle: " + " -> ".join(cycle))
        if current == 2:
            return
        state[name] = 1
        trail.append(name)
        for dep in dependencies[name]:
            visit(dep)
        trail.pop()
        state[name] = 2

    for name in dependencies:
        visit(name)


def effective_tools(
    *layers: dict, disabled: Collection[str] = ()
) -> dict[str, Tool]:
    merged = _merged_entries(layers)
    known_disabled = set(disabled)
    pending: list[tuple[Tool, tuple[str, ...]]] = []
    for name, entry in merged.items():
        fields = {
            "enabled",
            "command",
            "package",
            "version",
            "install",
            "version_args",
            "install_args",
            "post_install_args",
            "depends_on",
        }
        if unknown := entry.keys() - fields:
            fail(f"tool {name}: unknown fields {', '.join(sorted(unknown))}")
        if type(entry.get("enabled", True)) is not bool:
            fail(f"tool {name}: enabled must be a boolean")
        if not entry.get("enabled", True):
            known_disabled.add(name)
            continue
        for key in ("command", "package", "version"):
            if key in entry and not isinstance(entry[key], str):
                fail(f"tool {name}: {key} must be a string")
        command = entry.get("command", name)
        if not IDENTIFIER.fullmatch(command):
            fail(f"tool {name}: invalid command {command!r}")
        package = entry.get("package", name)
        if not re.fullmatch(
            r"(?:@[A-Za-z0-9._-]+/)?[A-Za-z0-9][A-Za-z0-9.+_-]*(?:\[[A-Za-z0-9._,-]+\])?",
            package,
        ):
            fail(f"tool {name}: invalid package name or extras {package!r}")
        normalized: dict[str, list[str]] = {}
        for key in (
            "install",
            "version_args",
            "install_args",
            "post_install_args",
            "depends_on",
        ):
            if key not in entry:
                continue
            items = entry[key]
            if key in {"install", "depends_on"} and isinstance(items, str):
                items = [items]
            if not isinstance(items, list) or not all(
                isinstance(i, str) and "\0" not in i for i in items
            ):
                fail(f"tool {name}: {key} must be an array of strings")
            normalized[key] = items
        raw_deps = tuple(dict.fromkeys(normalized.get("depends_on", ())))
        for dep in raw_deps:
            if not IDENTIFIER.fullmatch(dep):
                fail(f"tool {name}: invalid dependency name {dep!r}")
            if dep == name:
                fail(f"tool {name}: cannot depend on itself")
        methods = tuple(normalized.get("install", system_methods()))
        if not methods or set(methods) - _declarable_methods():
            fail(f"tool {name}: invalid installation methods {methods}")
        extras = frozenset()
        if "uv" in methods:
            try:
                extras = frozenset(Requirement(package).extras)
            except InvalidRequirement:
                fail(f"tool {name}: invalid uv package or extras {package!r}")
        version = entry.get("version", "")
        version_range(version)
        pending.append(
            (
                Tool(
                    name,
                    command,
                    package,
                    version,
                    methods,
                    tuple(
                        normalized.get(
                            "version_args",
                            ["-version" if command == "ffmpeg" else "--version"],
                        )
                    ),
                    tuple(normalized.get("install_args", ())),
                    extras,
                    tuple(normalized.get("post_install_args", ())),
                ),
                raw_deps,
            )
        )
    enabled_names = {tool.name for tool, _ in pending}
    known_disabled -= enabled_names
    active_deps: dict[str, tuple[str, ...]] = {}
    for tool, raw_deps in pending:
        for dep in raw_deps:
            if dep not in enabled_names and dep not in known_disabled:
                fail(f"tool {tool.name}: unknown dependency {dep!r}")
        active_deps[tool.name] = tuple(
            dep for dep in raw_deps if dep in enabled_names
        )
    _validate_dependency_cycles(active_deps)
    return {
        tool.name: replace(tool, depends_on=active_deps[tool.name])
        for tool, _ in pending
    }


def catalog(root: Path | str | None, profile: str | None, **scope) -> dict[str, Tool]:
    config = effective_config(root_value=root, profile_name=profile, **scope)
    return effective_tools(config.data, disabled=config.disabled_tools)


def select_tools(tools: dict[str, Tool], name: str | None) -> list[Tool]:
    if name is None:
        return list(tools.values())
    if name not in tools:
        fail(f"tool is not in the effective catalog: {name}")
    return [tools[name]]


def resolve_tool_order(
    tools: dict[str, Tool],
    names: Iterable[str] | None = None,
    *,
    include_deps: bool = True,
) -> list[Tool]:
    if names is None:
        seed_names = list(tools)
    else:
        seed_names = list(dict.fromkeys(names))
        if not seed_names:
            seed_names = list(tools)
        else:
            for name in seed_names:
                if name not in tools:
                    fail(f"tool is not in the effective catalog: {name}")
    if not include_deps:
        return [tools[name] for name in seed_names]
    ordered: list[Tool] = []
    visited: set[str] = set()

    def visit(name: str) -> None:
        if name in visited:
            return
        visited.add(name)
        tool = tools[name]
        for dep in tool.depends_on:
            if dep in tools:
                visit(dep)
        ordered.append(tool)

    for name in seed_names:
        visit(name)
    return ordered


def edit_tool(
    root: Path | str | None,
    profile: str | None,
    name: str,
    updates: dict | None,
    dry_run: bool,
    *,
    preview_diff: bool = False,
    **scope,
) -> str:
    node = resolve_writable_node(
        Path.cwd(), root_value=root, profile_name=profile, create_profile=True, **scope
    )
    documents = NodeDocuments()
    layers = resolve_config_stack(
        Path.cwd(),
        root_value=root,
        profile_name=profile,
        config_value=scope.get("config_value"),
        global_only=scope.get("global_scope", False),
        writable_profile=node,
        read_layer=documents.data,
    )
    inherited = _merged_entries(
        documents.data(n.path) for n in layers if n.config_dir != node.config_dir
    )
    path = node.path
    original, doc = documents.document(path)
    table = doc.setdefault("tool", {})
    _table(doc)
    inherited_enabled = False
    if updates is None:
        inherited_enabled = name in inherited and inherited[name].get("enabled", True)
        if name not in table and not inherited_enabled:
            fail(f"tool is not in the effective catalog: {name}")
        if inherited_enabled:
            table[name] = {"enabled": False}
        else:
            del table[name]
    else:
        entry = table.setdefault(name, {})
        if name in inherited:
            entry["enabled"] = True
        elif entry.get("enabled") is False:
            entry.pop("enabled")
        entry.update(
            {key: value for key, value in updates.items() if value is not None}
        )

    def read_edited(layer_path: Path) -> dict:
        return doc if layer_path == path else documents.data(layer_path)

    effective_tools(*(read_edited(n.path) for n in layers))
    if updates is None and not inherited_enabled and node.profile_name is None:
        for child_profile in node.profiles():
            profile_layers = resolve_profile_stack(layers, child_profile, read_edited)
            try:
                effective_tools(*(read_edited(n.path) for n in profile_layers))
            except WorkspaceError as exc:
                fail(f"profile {child_profile}: {exc}")
    if dry_run:
        return (
            preview_config_edit(path, original, doc)
            if preview_diff
            else render_toml(doc, original=original)
        )
    write_toml(path, doc, original=original)
    return str(path)


@dataclass(frozen=True)
class Status:
    path: Path | None
    version: Version | None
    status: str

    def display(self, name: str) -> str:
        return f"{name}\t{self.status}\t{self.version or '-'}\t{self.path or '-'}"


def probe(tool: Tool, path: Path | None = None) -> Status:
    if path is None and (found := shutil.which(tool.command)):
        path = Path(found).absolute()
    if path is None or not path.is_file():
        return Status(None, None, "missing")
    try:
        # Python CLIs can import large converter libraries on their first run.
        output = process([str(path), *tool.version_args], timeout=60, check=False)
    except WorkspaceError:
        return Status(path, None, "unavailable")
    if output.returncode:
        # Some working commands have no version switch. Other failures (e.g. a
        # missing runtime dependency) also prevent the tool from being used.
        diagnostic = (output.stderr or output.stdout).lower()
        unsupported = any(
            s in diagnostic
            for s in (
                "unknown option",
                "unrecognized argument",
                "unrecognized option",
                "unknown flag",
            )
        )
        if not unsupported:
            return Status(path, None, "unavailable")
        version = None
    else:
        version = upstream_version(output.stdout or output.stderr)
    if version is not None:
        state = "available" if tool.accepts(version) else "version-mismatch"
    else:
        state = "version-unknown" if version_range(tool.version) else "available"
    return Status(path, version, state)

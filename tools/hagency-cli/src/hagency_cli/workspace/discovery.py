from __future__ import annotations

import shlex
import tomllib
from dataclasses import dataclass
from functools import cache
from pathlib import Path
from typing import Literal

from hagency_cli.paths import expand_path, user_config_dir, user_state_dir
from hagency_cli.workspace.config import (
    INITIAL_CONFIG,
    read_node_document,
    read_toml,
    render_toml,
    write_toml,
    write_toml_document,
)
from hagency_cli.workspace.errors import WorkspaceError, fail

WORKSPACE_CONFIG_REL = Path(".agents/config/hagency")
CONFIG_TOML = "config.toml"
CLEANUP_TOML = "cleanup.toml"
MODEL_PROXY_TOML = "model-proxy.toml"


@dataclass(frozen=True)
class ConfigNode:
    config_dir: Path
    anchor_root: Path
    workspace_root: Path | None = None
    kind: Literal["global", "workspace", "config", "profile"] = "config"
    profile_name: str | None = None

    @property
    def path(self) -> Path:
        return self.config_dir / CONFIG_TOML

    def profile(self, name: str) -> ConfigNode:
        if not name or name in {".", ".."} or any(char in name for char in "/\\:\0"):
            fail(f"unsafe profile name: {name!r}")
        return ConfigNode(
            (self.config_dir / "profiles" / name).resolve(),
            self.anchor_root,
            kind="profile",
            profile_name=name,
        )

    def profiles(self) -> tuple[str, ...]:
        return tuple(
            sorted(
                p.name for p in (self.config_dir / "profiles").glob("*") if p.is_dir()
            )
        )


def node_for_directory(directory: Path) -> ConfigNode:
    directory = directory.resolve()
    if directory == user_config_dir().resolve():
        return ConfigNode(directory, directory, kind="global")
    if Path(*directory.parts[-3:]) == WORKSPACE_CONFIG_REL:
        root = directory.parents[2]
        return ConfigNode(directory, root, root, "workspace")
    if Path(directory.parent.name) == Path("profiles"):
        return node_for_directory(directory.parent.parent).profile(directory.name)
    return ConfigNode(directory, directory)


def ensure_global_config(*, environ=None, home=None) -> Path:
    path = user_config_dir(environ=environ, home=home) / CONFIG_TOML
    if not path.exists():
        try:
            write_toml_document(
                path,
                INITIAL_CONFIG,
                original=None,
                wait=True,
                state_dir=user_state_dir(environ=environ, home=home),
            )
        except WorkspaceError:
            if not path.is_file():
                raise
    return path


def find_local_workspace(start: Path) -> Path | None:
    start = start.resolve()
    global_dir = user_config_dir().resolve()
    for candidate in (start, *start.parents):
        directory = candidate / WORKSPACE_CONFIG_REL
        if directory.is_dir() and directory.resolve() != global_dir:
            return candidate
    return None


def resolve_writable_node(
    cwd: Path,
    *,
    root_value=None,
    config_value=None,
    global_scope=False,
    profile_name=None,
    create_profile=False,
) -> ConfigNode:
    if sum((root_value is not None, config_value is not None, global_scope)) > 1:
        fail("--root, --config and --global are mutually exclusive")
    if config_value is not None:
        directory = expand_path(str(config_value), cwd)
    else:
        root = expand_path(str(root_value), cwd) if root_value is not None else None
        if root is None and not global_scope:
            root = find_local_workspace(cwd)
        directory = user_config_dir() if root is None else root / WORKSPACE_CONFIG_REL
    node = node_for_directory(directory)
    if profile_name is not None:
        explicit = root_value is not None or config_value is not None or global_scope
        profile = node.profile(profile_name)
        if not explicit and not profile.config_dir.is_dir():
            # A node owns its mounts: edit their existing profile, not a new layer.
            mounted = _expand((node,), cache(read_mounts), skip_missing=True)
            existing = [
                (n, candidate)
                for n in mounted
                if (candidate := n.profile(profile_name)).config_dir.is_dir()
            ]
            if len(existing) > 1:
                choices = "\n".join(
                    "  " + shlex.join(["-c", str(n.config_dir)]) for n, _ in existing
                )
                fail(
                    f"profile {profile_name!r} exists in several included nodes; choose one:\n{choices}"
                )
            if existing:
                profile = existing[0][1]
        node = profile
        if not create_profile and not node.config_dir.is_dir():
            fail(f"unknown profile: {profile_name}")
    return node


def _target(value: str, anchor: Path) -> ConfigNode | None:
    path = expand_path(value, anchor)
    if (path / WORKSPACE_CONFIG_REL).is_dir():
        path = path / WORKSPACE_CONFIG_REL
    elif not (
        path.is_dir()
        and any(
            (path / name).exists()
            for name in (CONFIG_TOML, CLEANUP_TOML, MODEL_PROXY_TOML, "profiles")
        )
    ):
        return None
    return node_for_directory(path)


def read_mounts(path: Path) -> dict:
    """Discover reachable nodes independently of the workspace business schema."""
    try:
        with path.open("rb") as handle:
            includes = tomllib.load(handle).get("include", [])
    except (FileNotFoundError, UnicodeError, tomllib.TOMLDecodeError):
        return {}
    except OSError as exc:
        fail(f"cannot read mounts from {path}: {exc}")
    if not isinstance(includes, list):
        return {}
    return {
        "include": [v for v in includes if isinstance(v, str) and v and "\0" not in v]
    }


def _expand(roots, read_layer, *, skip_missing=False) -> tuple[ConfigNode, ...]:
    visited = set()
    descending = []
    active = []

    def visit(node):
        directory = node.config_dir
        if directory in active:
            fail(
                "config include cycle detected: "
                + " -> ".join(map(str, [*active, directory]))
            )
        if directory in visited:
            return
        active.append(directory)
        descending.append(node)
        data = read_layer(node.path)
        for target in reversed(data.get("include", [])):
            child = _target(target, node.anchor_root)
            if child is not None:
                visit(child)
            elif not skip_missing:
                path = expand_path(target, node.anchor_root)
                recovery = shlex.join(
                    ["hgc", "config", "exclude", str(path), "-c", str(directory)]
                )
                fail(
                    f"not a configuration node: {path} (included by {node.path}); remove it with: {recovery}"
                )
        active.pop()
        visited.add(directory)

    # Reverse postorder is preorder with reversed siblings. The first visit
    # in this direction is the last occurrence in the requested merge chain.
    for root in reversed(tuple(roots)):
        visit(root)
    return tuple(reversed(descending))


def resolve_config_stack(
    cwd: Path,
    *,
    root_value=None,
    config_value=None,
    global_only=False,
    profile_name=None,
    read_layer=None,
    mounts_only=False,
    writable_profile: ConfigNode | None = None,
) -> tuple[ConfigNode, ...]:
    local = resolve_writable_node(
        cwd, root_value=root_value, config_value=config_value, global_scope=global_only
    )
    if (root_value or config_value) and not local.config_dir.is_dir():
        fail(f"missing config directory: {local.config_dir}")
    global_node = node_for_directory(user_config_dir())
    if read_layer is None:
        read_layer = cache(read_mounts if mounts_only else read_toml)
    base = _expand((global_node, local), read_layer, skip_missing=mounts_only)
    if profile_name is None:
        return base
    return resolve_profile_stack(
        base,
        profile_name,
        read_layer,
        writable_profile=writable_profile,
        skip_missing=mounts_only,
    )


def resolve_profile_stack(
    base, profile_name, read_layer, *, writable_profile=None, skip_missing=False
):
    profiles = [node.profile(profile_name) for node in base]
    profiles = [
        node
        for node in profiles
        if node == writable_profile or node.config_dir.is_dir()
    ]
    if not profiles:
        fail(f"unknown profile: {profile_name}")
    ordered = {node.config_dir: node for node in base}
    for node in _expand(profiles, read_layer, skip_missing=skip_missing):
        ordered.pop(node.config_dir, None)
        ordered[node.config_dir] = node
    return tuple(ordered.values())


def init_config_node(node: ConfigNode, *, force: bool, dry_run: bool) -> str:
    original = node.path.read_bytes() if node.path.exists() else None
    if original is not None and not force:
        fail(f"config already exists: {node.path}")
    if dry_run:
        return f"Would initialize {node.path}\n{INITIAL_CONFIG.rstrip()}"
    write_toml_document(node.path, INITIAL_CONFIG, original=original)
    return f"initialized config: {node.path}"


def include_config_targets(
    node: ConfigNode, targets: list[str], cwd: Path, *, dry_run: bool
) -> str:
    return _edit_includes(node, targets, cwd, remove=False, dry_run=dry_run)


def exclude_config_targets(
    node: ConfigNode, targets: list[str], cwd: Path, *, dry_run: bool
) -> str:
    return _edit_includes(node, targets, cwd, remove=True, dry_run=dry_run)


def _edit_includes(
    node: ConfigNode, targets: list[str], cwd: Path, *, remove: bool, dry_run: bool
) -> str:
    original, data = read_node_document(node.path)
    includes = data.setdefault("include", [])

    def identity(value, anchor):
        # Exclusion also works after an included directory has been deleted.
        path = expand_path(value, anchor).resolve()
        return (
            path.parents[2] if Path(*path.parts[-3:]) == WORKSPACE_CONFIG_REL else path
        )

    for value in targets:
        key = identity(value, cwd)
        matches = [v for v in includes if identity(v, node.anchor_root) == key]
        if remove:
            if not matches:
                fail(f"not included: {key}")
            includes[:] = [v for v in includes if v not in matches]
        elif not matches:
            if _target(value, cwd) is None:
                fail(f"not a configuration node: {expand_path(value, cwd)}")
            includes.append(str(expand_path(value, cwd).resolve()))

    def check_graph():
        _expand([node], lambda path: data if path == node.path else read_toml(path))

    if dry_run:
        if not remove:
            check_graph()
        return render_toml(data, original=original).rstrip()
    write_toml(
        node.path, data, original=original, preflight=None if remove else check_graph
    )
    return str(node.path)

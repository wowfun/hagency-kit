from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path

from hagency_cli.paths import expand_path
from hagency_cli.workspace.config import NodeDocuments
from hagency_cli.workspace.discovery import ConfigNode, resolve_config_stack
from hagency_cli.workspace.errors import WorkspaceError, fail
from hagency_cli.workspace.events import Progress, emit_event
from hagency_cli.workspace.sources import (
    is_local_git_address,
    resolve_sources,
    validate_git_url,
    validate_source_name,
)


@dataclass(frozen=True)
class EffectiveConfig:
    nodes: tuple[ConfigNode, ...]
    data: dict
    origins: dict[tuple[str, str], ConfigNode]

    @property
    def disabled_tools(self) -> frozenset[str]:
        return frozenset(
            name
            for section, name in self.origins
            if section == "tool" and name not in self.data["tool"]
        )

    def sources(self, checkout_dir=None, *, invalid=None, only=None):
        return resolve_sources(
            self.data,
            repo_root=self.nodes[-1].anchor_root,
            checkout_override=checkout_dir,
            invalid=invalid,
            only=only,
        )


def _source_entry(previous, entry, node):
    if not isinstance(entry, dict):
        return entry  # Report individual invalid sources during inspection.
    if not isinstance(previous, dict):
        previous = {}
    if (
        "remote" in entry
        and "remote" not in previous
        or "remote" not in entry
        and "path" in entry
        and "remote" in previous
    ):
        previous = {}
    merged = {**previous, **entry}
    if isinstance(entry.get("path"), str) and entry["path"]:
        merged["path"] = str(expand_path(entry["path"], node.anchor_root))
    if isinstance(entry.get("remote"), dict):
        inherited = previous.get("remote")
        remote = (
            {**inherited, **entry["remote"]}
            if isinstance(inherited, dict)
            else dict(entry["remote"])
        )
        url = entry["remote"].get("url")
        if isinstance(url, str) and url and is_local_git_address(url):
            # Preserve malformed addresses for per-source diagnostics. In particular,
            # anchoring must not turn a leading dash into an accepted local Git path.
            try:
                validate_git_url(url, allow_local=True)
            except WorkspaceError:
                pass
            else:
                remote["url"] = str(expand_path(url, node.anchor_root))
        merged["remote"] = remote
    return merged


def merge_nodes(
    nodes: tuple[ConfigNode, ...], read_layer, *, progress: Progress | None = None
) -> EffectiveConfig:
    data = {section: {} for section in ("defaults", "source", "skill", "tool")}
    origins = {}
    workspace_ids = {}
    for node in nodes:
        layer = read_layer(node.path)
        for key in ("name", "description"):
            if key in layer:
                data[key] = layer[key]
        for key, value in layer.get("defaults", {}).items():
            if (
                key in ("checkout_dir", "checkout_dir_windows")
                and isinstance(value, str)
                and value
            ):
                value = str(expand_path(value, node.anchor_root))
            data["defaults"][key] = value
            origins["defaults", key] = node
        ws = node.workspace_root
        if ws is not None:
            name = layer.get("name", ws.name)
            try:
                validate_source_name(name)
            except WorkspaceError:
                if "name" in layer:
                    fail(f"invalid workspace source name {name!r} in {node.path}")
            else:
                if name in workspace_ids:
                    emit_event(
                        progress,
                        f"Warning: implicit source {name!r} from {ws} overrides "
                        f"{workspace_ids[name]}; set distinct workspace names in config.toml",
                        severity="warning",
                    )
                workspace_ids[name] = ws
                data["source"][name] = {"path": str(ws)}
                origins["source", name] = node
        for section in ("source", "skill", "tool"):
            for name, entry in layer.get(section, {}).items():
                previous = data[section].get(name, {})
                if section == "source":
                    entry = _source_entry(previous, entry, node)
                elif not isinstance(entry, dict):
                    fail(f"{section}.{name} must be a table: {node.path}")
                elif section == "tool":
                    entry = {**previous, **entry}
                if (
                    isinstance(entry, dict)
                    and type(entry.get("enabled", True)) is not bool
                ):
                    fail(f"{section}.{name}.enabled must be a boolean")
                data[section][name] = entry
                origins[section, name] = node
    for section in ("source", "skill", "tool"):
        data[section] = {
            k: v
            for k, v in data[section].items()
            if not isinstance(v, dict) or v.get("enabled", True)
        }
    return EffectiveConfig(nodes, data, origins)


def effective_config(
    cwd=None,
    *,
    root_value=None,
    config_value=None,
    global_scope=False,
    profile_name=None,
    writable_profile=None,
    read_layer=None,
    progress=None,
) -> EffectiveConfig:
    if read_layer is None:
        read_layer = NodeDocuments().data
    nodes = resolve_config_stack(
        cwd or Path.cwd(),
        root_value=root_value,
        config_value=config_value,
        global_only=global_scope,
        profile_name=profile_name,
        writable_profile=writable_profile,
        read_layer=read_layer,
    )
    return merge_nodes(nodes, read_layer, progress=progress)

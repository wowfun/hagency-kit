from __future__ import annotations

from pathlib import Path

from hagency_cli.kernel.capabilities import SERVICE_TOOLS, ToolsService
from hagency_cli.kernel.services import active_services
from hagency_cli.workspace.config import NodeDocuments, render_toml
from hagency_cli.workspace.context import EffectiveConfig, effective_config, merge_nodes
from hagency_cli.workspace.discovery import (
    CLEANUP_TOML,
    CONFIG_TOML,
    MODEL_PROXY_TOML,
    ensure_global_config,
    exclude_config_targets,
    include_config_targets,
    init_config_node,
    resolve_config_stack,
    resolve_profile_stack,
    resolve_writable_node,
)
from hagency_cli.workspace.errors import WorkspaceError, fail
from hagency_cli.workspace.events import Progress, emit_event
from hagency_cli.workspace.selections import (
    apply_skill_selections,
    inspect_skill_selections,
)
from hagency_cli.workspace.skills import (
    LinkMode,
    SkillConflictUI,
    SkillLinkCandidate,
    resolve_link_mode,
    resolve_skill_install_dir,
    skill_scans,
)


def init_config(cwd: Path, *, profile_name, force, dry_run, **scope):
    if not any(scope.values()):
        scope["root_value"] = cwd
    node = resolve_writable_node(
        cwd, profile_name=profile_name, create_profile=True, **scope
    )
    if node.kind != "global":
        ensure_global_config()
    return init_config_node(node, force=force, dry_run=dry_run)


def _mount_node(cwd, profile_name, scope):
    if not any(scope.values()):
        scope["global_scope"] = True
    return resolve_writable_node(cwd, profile_name=profile_name, **scope)


def include_configs(cwd: Path, targets: list[str], *, profile_name, dry_run, **scope):
    node = _mount_node(cwd, profile_name, scope)
    return include_config_targets(node, targets, cwd, dry_run=dry_run)


def exclude_configs(cwd: Path, targets: list[str], *, profile_name, dry_run, **scope):
    node = _mount_node(cwd, profile_name, scope)
    return exclude_config_targets(node, targets, cwd, dry_run=dry_run)


def config_files(node):
    return [
        node.config_dir / name
        for name in (CONFIG_TOML, CLEANUP_TOML, MODEL_PROXY_TOML)
        if (node.config_dir / name).is_file()
    ]


def list_config_layers(config):
    for index, node in enumerate(config.nodes, 1):
        files = ", ".join(p.name for p in config_files(node))
        yield f"{index}\t{node.kind}\t{node.config_dir}\t{files}\t{', '.join(node.profiles())}"


def list_available_profiles(*, global_scope=False, **scope):
    read_layer = NodeDocuments().data
    base = resolve_config_stack(
        Path.cwd(), global_only=global_scope, read_layer=read_layer, **scope
    )
    for name in sorted({name for node in base for name in node.profiles()}):
        nodes = resolve_profile_stack(base, name, read_layer)
        data = merge_nodes(nodes, read_layer).data
        yield f"{name}\t{data.get('description', '')}\t{','.join(data['skill'])}"


def show_effective_config(config: EffectiveConfig, *, progress=None):
    invalid = {}
    sources = config.sources(invalid=invalid)
    for name, problem in invalid.items():
        emit_event(
            progress,
            f"Warning: invalid source {name}: {problem} ({config.origins['source', name].path})",
            severity="warning",
        )
    result = inspect_skill_selections(
        config.nodes[-1].profile_name,
        config.data,
        skill_scans(sources),
        invalid_sources=invalid,
        progress=progress,
        collect_links=False,
    )
    for problem in result.problems:
        emit_event(progress, f"Warning: {problem}", severity="warning")
    return render_toml(
        {key: value for key, value in config.data.items() if value != {}}
    )


def _require_tools_service() -> ToolsService:
    service = active_services().get(SERVICE_TOOLS)
    if not isinstance(service, ToolsService):
        fail("tool support is not enabled")
    return service


def apply_config_to_directory(
    *,
    profile_name: str | None,
    config_value: str | None = None,
    global_scope: bool = False,
    cwd: Path,
    skills_path: str | None,
    skills_root: str | None,
    copy: bool,
    link_mode: LinkMode | None,
    root_value: str | None,
    checkout_dir: str | None,
    dry_run: bool,
    conflict_ui: SkillConflictUI | None = None,
    progress: Progress | None = None,
    with_tools: bool = False,
    install_dir: str | None = None,
) -> tuple[SkillLinkCandidate, ...]:
    config = effective_config(
        cwd,
        root_value=root_value,
        config_value=config_value,
        profile_name=profile_name,
        global_scope=global_scope,
        progress=progress,
    )
    invalid = {}
    sources = config.sources(checkout_dir, invalid=invalid)
    profile = config.data
    skills_dir = resolve_skill_install_dir(
        skills_path,
        skills_root,
        False,
        cwd,
    )
    emit_event(progress, f"Skills destination: {skills_dir}")
    tools_service: ToolsService | None = None
    tools: dict[str, object] = {}
    if with_tools:
        tools_service = _require_tools_service()
        tools = tools_service.effective_tools(profile)
    links = apply_skill_selections(
        profile,
        sources,
        skills_dir,
        link_mode=resolve_link_mode(copy, link_mode),
        profile_name=profile_name,
        invalid_sources=invalid,
        dry_run=dry_run,
        conflict_ui=conflict_ui,
        progress=progress,
    )
    if tools_service is not None:
        failures = []
        for tool in tools.values():
            try:
                tools_service.install_tool(
                    tool,
                    install_dir=install_dir,
                    dry_run=dry_run,
                    progress=progress,
                )
            except WorkspaceError as exc:
                tool_name = getattr(tool, "name", "<tool>")
                failures.append(f"{tool_name}: {exc}")
        if failures:
            fail("tool installation failed:\n" + "\n".join(failures))
    return links

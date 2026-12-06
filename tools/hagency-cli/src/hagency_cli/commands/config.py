from __future__ import annotations

from pathlib import Path
from typing import Annotated

import typer

from hagency_cli.commands.completion import complete_directory
from hagency_cli.commands.options import (
    ConfigDir,
    DryRun,
    GlobalScope,
    ProfileOption,
    WorkspaceRootOption,
    common_option,
)
from hagency_cli.commands.shared import (
    aliased_command,
    command_errors,
    make_app,
    render_event,
    require_at_most_one,
)
from hagency_cli.workspace.context import effective_config
from hagency_cli.workspace.operations.config import (
    apply_config_to_directory,
    config_files,
    exclude_configs,
    include_configs,
    init_config,
    list_available_profiles,
    list_config_layers,
    show_effective_config,
)
from hagency_cli.workspace.skills import LinkMode

config_app = make_app(
    help_text="Manage recursive configuration layers and apply skills.",
    add_completion=False,
)
Targets = Annotated[
    list[str],
    typer.Argument(
        help="Workspace or configuration directories", autocompletion=complete_directory
    ),
]
WriteRoot = Annotated[
    str | None,
    common_option(
        "--root",
        help="Workspace whose configuration to edit",
        autocompletion=complete_directory,
    ),
]


def _scope(root, config, global_scope):
    return dict(root_value=root, config_value=config, global_scope=global_scope)


@config_app.command("init", short_help="Initialize a configuration node.")
@command_errors
def config_init(
    root: WriteRoot = None,
    config: ConfigDir = None,
    global_scope: GlobalScope = False,
    profile: ProfileOption = None,
    force: Annotated[
        bool, common_option("--force", help="Replace existing config.toml")
    ] = False,
    dry_run: DryRun = False,
):
    """Initialize config.toml in the current workspace directory or the specified node.
    --force replaces the entire config.
    """
    scope = _scope(root, config, global_scope)
    print(
        init_config(
            Path.cwd(), profile_name=profile, force=force, dry_run=dry_run, **scope
        )
    )


@aliased_command(
    config_app,
    "include",
    aliases=("add", "a"),
    short_help="Mount configuration directories.",
)
@command_errors
def config_include(
    targets: Targets,
    root: WriteRoot = None,
    config: ConfigDir = None,
    global_scope: GlobalScope = False,
    profile: ProfileOption = None,
    dry_run: DryRun = False,
):
    """Mount workspaces or config directories, by default in the global node."""
    print(
        include_configs(
            Path.cwd(),
            targets,
            profile_name=profile,
            dry_run=dry_run,
            **_scope(root, config, global_scope),
        )
    )


@aliased_command(
    config_app,
    "exclude",
    aliases=("remove", "rm"),
    short_help="Unmount configuration directories.",
)
@command_errors
def config_exclude(
    targets: Targets,
    root: WriteRoot = None,
    config: ConfigDir = None,
    global_scope: GlobalScope = False,
    profile: ProfileOption = None,
    dry_run: DryRun = False,
):
    """Remove mounts from the selected node without deleting their files."""
    print(
        exclude_configs(
            Path.cwd(),
            targets,
            profile_name=profile,
            dry_run=dry_run,
            **_scope(root, config, global_scope),
        )
    )


@aliased_command(
    config_app,
    "list",
    aliases=("ls",),
    short_help="List active layers or available profiles.",
)
@command_errors
def config_list(
    root: WorkspaceRootOption = None,
    config: ConfigDir = None,
    global_scope: GlobalScope = False,
    profile: ProfileOption = None,
    profiles: Annotated[
        bool, typer.Option("--profiles", help="List available profiles")
    ] = False,
):
    """List active configuration nodes in increasing priority order."""
    scope = _scope(root, config, global_scope)
    rows = (
        list_available_profiles(**scope)
        if profiles
        else list_config_layers(
            effective_config(profile_name=profile, progress=render_event, **scope)
        )
    )
    for row in rows:
        print(row)


@config_app.command("show", short_help="Show effective TOML or participating files.")
@command_errors
def config_show(
    root: WorkspaceRootOption = None,
    config: ConfigDir = None,
    global_scope: GlobalScope = False,
    profile: ProfileOption = None,
    files: Annotated[
        bool, typer.Option("--files", help="Only list configuration files")
    ] = False,
):
    """Print the merged configuration. Diagnostics go to stderr."""
    effective = effective_config(
        profile_name=profile,
        progress=render_event,
        **_scope(root, config, global_scope),
    )
    if files:
        for node in effective.nodes:
            for path in config_files(node):
                print(path)
    else:
        print(show_effective_config(effective, progress=render_event), end="")


@aliased_command(
    config_app,
    "apply",
    aliases=("install", "i"),
    short_help="Install selected skills and optional tools.",
)
@command_errors
def config_apply_cli(
    profile: ProfileOption = None,
    config: ConfigDir = None,
    global_scope: GlobalScope = False,
    skills_path: Annotated[
        str | None,
        common_option(
            "--path",
            metavar="PATH",
            help="Exact skills directory",
            autocompletion=complete_directory,
        ),
    ] = None,
    with_tools: Annotated[
        bool,
        typer.Option("--with-tools", "-T", help="Also install effective tools"),
    ] = False,
    install_dir: Annotated[
        str | None,
        typer.Option(
            "--install-dir",
            help="Installation root for tools",
            autocompletion=complete_directory,
        ),
    ] = None,
    skills_root: Annotated[
        str | None,
        common_option(
            "--dir",
            metavar="DIR",
            help="Install under DIR/.agents/skills",
            autocompletion=complete_directory,
        ),
    ] = None,
    copy: Annotated[
        bool,
        typer.Option("--copy", "-cp", help="Copy skill directories instead of linking"),
    ] = False,
    link_mode: Annotated[
        LinkMode | None,
        typer.Option(
            "--link-mode",
            help="Install method (default: junction on Windows, symlink elsewhere)",
        ),
    ] = None,
    root: WorkspaceRootOption = None,
    checkout_dir: Annotated[
        str | None,
        typer.Option(
            "--checkout-dir",
            help="Checkout base for sources without an explicit path",
            autocompletion=complete_directory,
        ),
    ] = None,
    dry_run: Annotated[
        bool,
        common_option("--dry-run", help="Preview without writing"),
    ] = False,
) -> None:
    """Install selected skills into ./.agents/skills by default. Choose
    either --path or --dir. Existing links may be retargeted. Independent
    directories and previously installed, unselected skills are kept.

    Source checkouts must already exist. Resolve duplicate-name conflicts
    interactively or narrow the profile selection. With --with-tools, tool
    installation follows skill installation and reports failures together.
    """
    require_at_most_one({"--copy": copy, "--link-mode": link_mode})
    require_at_most_one({"--path": skills_path, "--dir": skills_root})
    if install_dir and not with_tools:
        raise typer.BadParameter("--install-dir requires --with-tools/-T")
    from hagency_cli.commands.skill_ui import QuestionarySkillConflictUI

    apply_config_to_directory(
        cwd=Path.cwd(),
        with_tools=with_tools,
        install_dir=install_dir,
        conflict_ui=QuestionarySkillConflictUI(),
        profile_name=profile,
        config_value=config,
        global_scope=global_scope,
        skills_path=skills_path,
        skills_root=skills_root,
        copy=copy,
        link_mode=link_mode,
        root_value=root,
        checkout_dir=checkout_dir,
        dry_run=dry_run,
        progress=render_event,
    )

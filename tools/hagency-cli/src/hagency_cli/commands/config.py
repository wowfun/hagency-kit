from __future__ import annotations

from pathlib import Path
from typing import Annotated, Literal

import typer
from typer._click.core import ParameterSource

from hagency_cli.commands.completion import (
    complete_config_object,
    complete_directory,
    complete_profile,
    complete_tool,
)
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
from hagency_cli.workspace.operations.config_objects import (
    edit_profile,
    edit_selections_or_remove_source,
)
from hagency_cli.workspace.operations.sources import add_source
from hagency_cli.workspace.skills import LinkMode
from hagency_cli.workspace.tool_catalog import edit_tool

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
ObjectType = Annotated[
    Literal["skill", "source", "profile", "tool"],
    typer.Option("--type", "-t", help="Kind of configuration object"),
]
Objects = Annotated[
    list[str],
    typer.Argument(
        help="Skill references, or one named configuration object",
        autocompletion=complete_config_object,
    ),
]


def _scope(root, config, global_scope):
    return {"root_value": root, "config_value": config, "global_scope": global_scope}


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


@config_app.command("include", short_help="Mount configuration directories.")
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


@config_app.command("exclude", short_help="Unmount configuration directories.")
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


_OBJECT_OPTION_TYPES = {
    **dict.fromkeys(
        ("--path", "--url", "--name", "--ref", "--remote-name"), ("source",)
    ),
    **dict.fromkeys(
        (
            "--version",
            "--install",
            "--package",
            "--command",
            "--version-arg",
            "--install-arg",
            "--post-install-arg",
            "--depends-on",
        ),
        ("tool",),
    ),
    "--checkout-dir": ("skill", "source"),
    "--profile": ("skill", "source", "tool"),
    "--force": ("profile",),
}


def _object_option(flag, description, *aliases, **kwargs):
    kinds = "/".join(_OBJECT_OPTION_TYPES[flag]).capitalize()
    return typer.Option(flag, *aliases, help=f"{kinds}: {description}", **kwargs)


ObjectProfile = Annotated[
    str | None,
    _object_option("--profile", "profile layer", "-P", autocompletion=complete_profile),
]


def _check_objects(ctx, objects, kind):
    if kind != "skill" and len(objects) != 1:
        raise typer.BadParameter(f"--type {kind} takes one object")
    for flag, kinds in _OBJECT_OPTION_TYPES.items():
        param = flag[2:].replace("-", "_")
        if kind not in kinds and ctx.get_parameter_source(param) not in (
            None,
            ParameterSource.DEFAULT,
        ):
            raise typer.BadParameter(f"{flag} requires --type {' or '.join(kinds)}")


@aliased_command(
    config_app, "add", aliases=("a",), short_help="Add configuration objects."
)
@command_errors
def config_add(
    ctx: typer.Context,
    objects: Objects,
    object_type: ObjectType = "skill",
    profile: ObjectProfile = None,
    root: WriteRoot = None,
    config: ConfigDir = None,
    global_scope: GlobalScope = False,
    dry_run: DryRun = False,
    path: Annotated[
        str | None,
        _object_option(
            "--path",
            "local directory or checkout",
            "-p",
            autocompletion=complete_directory,
        ),
    ] = None,
    url: Annotated[str | None, _object_option("--url", "Git remote URL")] = None,
    name: Annotated[
        str | None, _object_option("--name", "ID for a positional URL")
    ] = None,
    ref: Annotated[str | None, _object_option("--ref", "Git branch or tag")] = None,
    remote_name: Annotated[
        str | None, _object_option("--remote-name", "Git remote name")
    ] = None,
    checkout_dir: Annotated[
        str | None,
        _object_option(
            "--checkout-dir", "checkout base", autocompletion=complete_directory
        ),
    ] = None,
    version: Annotated[
        str | None, _object_option("--version", "version constraint")
    ] = None,
    install: Annotated[
        list[str] | None,
        _object_option(
            "--install", "installer in preference order (repeatable)", "--method", "-i"
        ),
    ] = None,
    package: Annotated[str | None, _object_option("--package", "package name")] = None,
    command: Annotated[
        str | None, _object_option("--command", "executable name")
    ] = None,
    version_arg: Annotated[
        list[str] | None,
        _object_option("--version-arg", "version probe argument (repeatable)"),
    ] = None,
    install_arg: Annotated[
        list[str] | None,
        _object_option("--install-arg", "installer argument (repeatable)"),
    ] = None,
    post_install_arg: Annotated[
        list[str] | None,
        _object_option("--post-install-arg", "post-install argument (repeatable)"),
    ] = None,
    depends_on: Annotated[
        list[str] | None,
        _object_option(
            "--depends-on",
            "required tool catalog name (repeatable)",
            autocompletion=complete_tool,
        ),
    ] = None,
) -> None:
    """Edit declarations in the nearest workspace (otherwise global), optionally in -P PROFILE.
    Skill references (SOURCE:selector, skill names or GitHub skill directory URLs) form one atomic edit.
    Quote 'SOURCE:*' to select an entire source."""
    _check_objects(ctx, objects, object_type)
    updates = {
        "version": version,
        "install": install or None,
        "package": package,
        "command": command,
        "version_args": version_arg or None,
        "install_args": install_arg or None,
        "post_install_args": post_install_arg or None,
        "depends_on": depends_on or None,
    }
    scope = _scope(root, config, global_scope)
    if object_type == "source":
        require_at_most_one({"--path": path, "--checkout-dir": checkout_dir})
        add_source(
            source_value=objects[0],
            name_value=name,
            url_value=url,
            path_value=path,
            ref_value=ref,
            remote_name=remote_name,
            checkout_dir=checkout_dir,
            profile_name=profile,
            sync=False,
            dry_run=dry_run,
            progress=render_event,
            **scope,
        )
    elif object_type == "tool":
        print(
            edit_tool(
                root,
                profile,
                objects[0],
                updates,
                dry_run,
                config_value=config,
                global_scope=global_scope,
                preview_diff=True,
            )
        )
    elif object_type == "profile":
        print(
            edit_profile(
                objects[0], remove=False, force=False, dry_run=dry_run, **scope
            )
        )
    else:
        print(
            edit_selections_or_remove_source(
                objects,
                section="skill",
                remove=False,
                profile_name=profile,
                dry_run=dry_run,
                checkout_dir=checkout_dir,
                **scope,
            )
        )


@aliased_command(
    config_app, "remove", aliases=("rm",), short_help="Remove configuration objects."
)
@command_errors
def config_remove(
    ctx: typer.Context,
    objects: Objects,
    object_type: ObjectType = "skill",
    profile: ObjectProfile = None,
    root: WriteRoot = None,
    config: ConfigDir = None,
    global_scope: GlobalScope = False,
    dry_run: DryRun = False,
    force: Annotated[
        bool,
        _object_option(
            "--force", "also remove auxiliary files in the profile directory", "-f"
        ),
    ] = False,
) -> None:
    """Deselect skills (SOURCE:selector or skill names) or remove a declaration
    without uninstalling its files. Removing a profile deletes its directory in
    the selected node."""
    _check_objects(ctx, objects, object_type)
    scope = _scope(root, config, global_scope)
    if object_type == "tool":
        print(
            edit_tool(
                root,
                profile,
                objects[0],
                None,
                dry_run,
                config_value=config,
                global_scope=global_scope,
                preview_diff=True,
            )
        )
    elif object_type == "profile":
        print(
            edit_profile(objects[0], remove=True, force=force, dry_run=dry_run, **scope)
        )
    else:
        print(
            edit_selections_or_remove_source(
                objects,
                section=object_type,
                remove=True,
                profile_name=profile,
                dry_run=dry_run,
                **scope,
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

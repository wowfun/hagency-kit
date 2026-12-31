from __future__ import annotations

from pathlib import Path
from typing import Annotated

import typer

from hagency_cli.commands.completion import (
    complete_directory,
    complete_profile,
    complete_tool,
)
from hagency_cli.commands.health import StaleDays, Strict, date_cell, show_check
from hagency_cli.commands.options import (
    ConfigDir,
    DryRun,
    GlobalScope,
    WorkspaceRootOption,
    common_option,
)
from hagency_cli.commands.shared import (
    aliased_command,
    command_errors,
    make_app,
    render_event,
)
from hagency_cli.workspace.context import effective_config
from hagency_cli.workspace.errors import fail
from hagency_cli.workspace.operations.tools import (
    check_tools,
    forget_installation,
    list_tools,
    manage_tool,
)
from hagency_cli.workspace.tool_catalog import (
    catalog,
    edit_tool,
    resolve_tool_order,
    select_tools,
)
from hagency_cli.workspace.tool_state import InvalidReceipt

tool_app = make_app(
    help_text="Manage workspace and profile tools.",
    add_completion=False,
)

Profile = Annotated[
    str | None,
    common_option(
        "--profile",
        autocompletion=complete_profile,
        help="Use the effective profile catalog",
    ),
]
Name = Annotated[
    str, typer.Argument(autocompletion=complete_tool, help="Tool catalog name")
]
Directory = Annotated[
    str | None,
    typer.Option(
        "--install-dir",
        autocompletion=complete_directory,
        help="Exact installation root",
    ),
]
Extra = Annotated[list[str] | None, typer.Argument(help="Installer arguments after --")]


@aliased_command(
    tool_app,
    "list",
    aliases=("ls",),
    short_help="List tool declarations and recorded installations.",
)
@command_errors
def tool_list(
    name: Annotated[str | None, typer.Argument(autocompletion=complete_tool)] = None,
    profile: Profile = None,
    root: WorkspaceRootOption = None,
    config: ConfigDir = None,
    global_scope: GlobalScope = False,
) -> None:
    """Read effective declarations and installation receipts without running tools."""
    entries = list_tools(
        root,
        profile,
        name,
        config_value=config,
        global_scope=global_scope,
        progress=render_event,
    )
    for index, entry in enumerate(entries):
        tool = entry.tool
        if index:
            print()
        print(tool.name)
        for key, value in (
            ("command", tool.command),
            ("configured_version", tool.version or "*"),
            ("install", ", ".join(tool.methods)),
            ("package", tool.package),
            *(
                (("depends_on", ", ".join(tool.depends_on)),)
                if tool.depends_on
                else ()
            ),
        ):
            print(f"    {key}: {value}")
        for record in entry.records:
            if isinstance(record, InvalidReceipt):
                print(f"    invalid-receipt: {record.reason}")
            else:
                print(f"    recorded: {record.path} ({record.method})")


@tool_app.command(
    "check", short_help="Check tool availability, receipts, age, and upstream updates."
)
@command_errors
def tool_check(
    names: Annotated[
        list[str] | None, typer.Argument(autocompletion=complete_tool)
    ] = None,
    profile: Profile = None,
    root: WorkspaceRootOption = None,
    config: ConfigDir = None,
    global_scope: GlobalScope = False,
    install_dir: Directory = None,
    no_deps: Annotated[
        bool,
        typer.Option("--no-deps", help="Skip declared tool dependencies"),
    ] = False,
    remote: Annotated[
        bool,
        typer.Option("--remote", help="Query the latest compatible upstream release"),
    ] = False,
    stale_days: StaleDays = None,
    strict: Strict = False,
) -> None:
    """Run version commands and check recorded installations. Errors exit 1."""
    report = check_tools(
        root,
        profile,
        names,
        install_dir=install_dir,
        remote=remote,
        stale_days=stale_days,
        include_deps=not no_deps,
        config_value=config,
        global_scope=global_scope,
        progress=render_event,
    )
    headers = ("Tool", "Status", "Version", "Modified", "Installer")

    def cells(i):
        row = (
            i.name,
            i.status,
            i.version or "-",
            date_cell(i.modified_at),
            i.method or "-",
        )
        if remote:
            row += (i.upstream or "-",)
        return (*row, str(i.path or "-"))

    if remote:
        headers += ("Upstream",)
    show_check((*headers, "Path"), cells, report, strict)


@aliased_command(tool_app, "add", aliases=("a",), short_help="Register or edit a tool.")
@command_errors
def tool_add(
    name: str,
    profile: Profile = None,
    root: WorkspaceRootOption = None,
    config: ConfigDir = None,
    global_scope: GlobalScope = False,
    dry_run: DryRun = False,
    version: Annotated[
        str | None, typer.Option(help="Exact version, comparison range or *")
    ] = None,
    install: Annotated[
        list[str] | None,
        typer.Option(
            "--install",
            "--method",
            "-i",
            help="Installer in preference order (repeatable)",
        ),
    ] = None,
    package: Annotated[
        str | None, typer.Option(help="Package name, optionally with uv extras")
    ] = None,
    command: Annotated[str | None, typer.Option(help="Executable name")] = None,
    version_arg: Annotated[
        list[str] | None, typer.Option(help="Version probe argument (repeatable)")
    ] = None,
    install_arg: Annotated[
        list[str] | None, typer.Option(help="Saved installer argument (repeatable)")
    ] = None,
    post_install_arg: Annotated[
        list[str] | None,
        typer.Option(help="Post-install executable argument (repeatable)"),
    ] = None,
    depends_on: Annotated[
        list[str] | None,
        typer.Option(
            "--depends-on",
            autocompletion=complete_tool,
            help="Required tool catalog name (repeatable)",
         ),
    ] = None,
) -> None:
    """Register a tool or edit its supplied fields. Profiles inherit other fields
    from the workspace declaration.

    \b
      hgc tool add playwright -i pnpm -i npm
    """
    print(
        edit_tool(
            root,
            profile,
            name,
            {
                "version": version,
                "install": install,
                "package": package,
                "command": command,
                "version_args": version_arg,
                "install_args": install_arg,
                "post_install_args": post_install_arg,
                "depends_on": depends_on,
            },
            dry_run,
            config_value=config,
            global_scope=global_scope,
        )
    )


@aliased_command(
    tool_app, "remove", aliases=("rm",), short_help="Remove a tool declaration."
)
@command_errors
def tool_remove(
    name: Name,
    profile: Profile = None,
    root: WorkspaceRootOption = None,
    config: ConfigDir = None,
    global_scope: GlobalScope = False,
    dry_run: DryRun = False,
) -> None:
    """Remove a tool declaration. Removing an inherited tool from a profile disables it there."""
    print(
        edit_tool(
            root,
            profile,
            name,
            None,
            dry_run,
            config_value=config,
            global_scope=global_scope,
        )
    )


def _change(
    action,
    name,
    profile,
    root,
    config,
    global_scope,
    install_dir,
    dry_run,
    extra=(),
    *,
    post_install=False,
    include_deps=False,
):
    plan = resolve_tool_order(
        catalog(
            root,
            profile,
            config_value=config,
            global_scope=global_scope,
            progress=render_event,
        ),
        (name,),
        include_deps=include_deps,
    )
    target = plan[-1]
    if post_install and not target.post_install_args:
        fail(f"{target.name}: no post_install_args configured")
    retry_options: list[str] = []
    if profile is not None:
        retry_options.extend(("--profile", profile))
    if root is not None:
        retry_options.extend(("--root", str(root)))
    if config is not None:
        retry_options.extend(("--config", str(config)))
    if global_scope:
        retry_options.append("--global")
    dep_dirs: list[Path] = []
    for dep in plan[:-1]:
        installed = manage_tool(
            dep,
            action,
            install_dir=install_dir,
            extra=(),
            dry_run=dry_run,
            post_install=False,
            retry_options=tuple(retry_options),
            progress=render_event,
            **({"extra_path_dirs": tuple(dep_dirs)} if dep_dirs else {}),
        )
        if isinstance(installed, Path):
            dep_dirs.append(installed.parent)
    manage_tool(
        target,
        action,
        install_dir=install_dir,
        extra=tuple(extra or ()),
        dry_run=dry_run,
        post_install=post_install,
        retry_options=tuple(retry_options),
        progress=render_event,
        **({"extra_path_dirs": tuple(dep_dirs)} if dep_dirs else {}),
    )


@aliased_command(
    tool_app,
    "install",
    aliases=("i",),
    short_help="Ensure a compatible tool is installed.",
)
@command_errors
def tool_install(
    name: Name,
    profile: Profile = None,
    root: WorkspaceRootOption = None,
    config: ConfigDir = None,
    global_scope: GlobalScope = False,
    install_dir: Directory = None,
    dry_run: DryRun = False,
    no_deps: Annotated[
        bool,
        typer.Option(
            "--no-deps",
            help="Skip declared tool dependencies",
        ),
    ] = False,
    post_install: Annotated[
        bool,
        typer.Option(
            "--post-install",
            help="Run configured post_install_args after ensuring the tool is installed",
        ),
    ] = False,
    extra: Extra = None,
) -> None:
    """Reuse a compatible installation or install the newest compatible release.
    Pass extra installer arguments after --.

    \b
      hgc tool install markitdown --install-dir ./tools -- --offline
      hgc tool install playwright --post-install
    """
    _change(
        "install",
        name,
        profile,
        root,
        config,
        global_scope,
        install_dir,
        dry_run,
        extra,
        post_install=post_install,
        include_deps=not no_deps,
    )


@aliased_command(
    tool_app,
    "upgrade",
    aliases=("update", "u"),
    short_help="Upgrade an installed tool.",
)
@command_errors
def tool_upgrade(
    name: Name,
    profile: Profile = None,
    root: WorkspaceRootOption = None,
    config: ConfigDir = None,
    global_scope: GlobalScope = False,
    install_dir: Directory = None,
    dry_run: DryRun = False,
    with_deps: Annotated[
        bool,
        typer.Option(
            "--with-deps",
            help="Also upgrade declared tool dependencies",
        ),
    ] = False,
    post_install: Annotated[
        bool,
        typer.Option(
            "--post-install",
            help="Run configured post_install_args after upgrading",
        ),
    ] = False,
    extra: Extra = None,
) -> None:
    """Upgrade a recorded or package-manager-owned tool within its configured range."""
    _change(
        "upgrade",
        name,
        profile,
        root,
        config,
        global_scope,
        install_dir,
        dry_run,
        extra,
        post_install=post_install,
        include_deps=with_deps,
    )


@tool_app.command(
    "uninstall", short_help="Uninstall a tool and retain its declaration."
)
@command_errors
def tool_uninstall(
    name: Name,
    profile: Profile = None,
    root: WorkspaceRootOption = None,
    config: ConfigDir = None,
    global_scope: GlobalScope = False,
    install_dir: Directory = None,
    dry_run: DryRun = False,
    forget: Annotated[
        bool,
        typer.Option(
            "--forget",
            help="Discard the installation receipt and keep the files and PATH",
        ),
    ] = False,
) -> None:
    """Uninstall a verified package and keep its declaration.

    Use --install-dir to select among recorded copies.
    """
    if forget:
        if profile is not None:
            select_tools(
                catalog(
                    root,
                    profile,
                    config_value=config,
                    global_scope=global_scope,
                    progress=render_event,
                ),
                name,
            )
        elif root is not None or config is not None:
            effective_config(root_value=root, config_value=config)
        forget_installation(name, install_dir, dry_run, render_event)
        return
    _change(
        "uninstall", name, profile, root, config, global_scope, install_dir, dry_run
    )

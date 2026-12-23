from __future__ import annotations

from pathlib import Path
from typing import Annotated

import typer

from hagency_cli.commands.completion import (
    complete_directory,
    complete_install_selector,
    complete_profile,
    complete_skill_add,
    complete_skill_check,
    complete_source,
)
from hagency_cli.commands.health import StaleDays, Strict, date_cell, show_check
from hagency_cli.commands.options import (
    ConfigDir,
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
from hagency_cli.workspace.catalog import discover_catalog
from hagency_cli.workspace.context import effective_config
from hagency_cli.workspace.operations.skills import add_skills
from hagency_cli.workspace.skill_check import check_skills
from hagency_cli.workspace.skills import LinkMode

skill_app = make_app(
    help_text="Discover, install, and check skills from local and Git sources.",
    add_completion=False,
)


@skill_app.command(
    "check",
    short_help="Check installed or profile skills for broken links and staleness.",
)
@command_errors
def skill_check_cli(
    names: Annotated[
        list[str] | None, typer.Argument(autocompletion=complete_skill_check)
    ] = None,
    skills_path: Annotated[
        str | None,
        common_option(
            "--path", help="Exact skills directory", autocompletion=complete_directory
        ),
    ] = None,
    skills_root: Annotated[
        str | None,
        common_option(
            "--dir",
            help="Inspect DIR/.agents/skills",
            autocompletion=complete_directory,
        ),
    ] = None,
    global_destination: Annotated[
        bool, common_option("--global", help="Inspect ~/.agents/skills")
    ] = False,
    profile: ProfileOption = None,
    sources: Annotated[
        list[str] | None,
        common_option(
            "--source", help="Filter by source", autocompletion=complete_source
        ),
    ] = None,
    remote: Annotated[
        bool, typer.Option("--remote", help="Compare with the remote branch or tag")
    ] = False,
    stale_days: StaleDays = None,
    strict: Strict = False,
    root: WorkspaceRootOption = None,
    config: ConfigDir = None,
    checkout_dir: Annotated[
        str | None,
        typer.Option(
            "--checkout-dir",
            help="Checkout base for sources without an explicit path",
            autocompletion=complete_directory,
        ),
    ] = None,
) -> None:
    """Check ./.agents/skills by default, or validate a profile's skill selections. Errors exit 1."""
    require_at_most_one({"--root": root, "--config": config})
    require_at_most_one(
        {
            "--path": skills_path,
            "--dir": skills_root,
            "--global": global_destination,
            "--profile": profile,
        }
    )
    report = check_skills(
        cwd=Path.cwd(),
        names=names or (),
        source_filters=sources or (),
        skills_path=skills_path,
        skills_root=skills_root,
        global_install=global_destination,
        profile_name=profile,
        root_value=root,
        config_value=config,
        checkout_dir=checkout_dir,
        remote=remote,
        stale_days=stale_days,
    )
    print(f"Checking {report.mode}: {report.target_label}")
    headers = ("Skill", "Status", "Source", "Updated", "Synced")

    def cells(i):
        row = (
            i.name,
            i.status,
            i.source_name or "-",
            "shallow" if i.updated_shallow else date_cell(i.updated_at),
            date_cell(i.synced_at),
        )
        return (*row, i.remote_state or "-") if remote else row

    if remote:
        headers += ("Remote",)
    show_check(headers, cells, report, strict)


def skill_list_command(
    *,
    source_filters: list[str],
    profile_name: str | None,
    root_value: str | None,
    checkout_dir: str | None,
    config_value: str | None = None,
    global_scope: bool = False,
) -> None:
    config = effective_config(
        root_value=root_value,
        config_value=config_value,
        global_scope=global_scope,
        progress=render_event,
        profile_name=profile_name,
    )
    entries = discover_catalog(
        config.sources(checkout_dir),
        selected_config=config.data if profile_name else None,
        profile_name=profile_name,
        source_filters=source_filters,
        progress=render_event,
    )
    for entry in entries:
        print(entry.reference)


@aliased_command(
    skill_app,
    "add",
    aliases=("a", "install", "i"),
    short_help="Install skills from a source, reference, or profile.",
)
@command_errors
def skill_add_cli(
    skill: Annotated[
        str | None,
        typer.Argument(
            help="Skill reference, source name, repository or GitHub skill directory URL, owner/repo, or local directory",
            autocompletion=complete_skill_add,
        ),
    ] = None,
    selectors: Annotated[
        list[str] | None,
        common_option(
            "--skill",
            help="Source-relative selector (repeatable, mutually exclusive with --all)",
            autocompletion=complete_install_selector,
        ),
    ] = None,
    all_skills: Annotated[
        bool, typer.Option("--all", help="Select all discovered skills")
    ] = False,
    source_name: Annotated[
        str | None,
        typer.Option(
            "--source-name", help="Local source name or repository ID (owner/repo)"
        ),
    ] = None,
    ref: Annotated[
        str | None,
        typer.Option(
            "--ref", help="Remote branch or tag; existing checkouts are never switched"
        ),
    ] = None,
    skills_path: Annotated[
        str | None,
        common_option(
            "--path",
            metavar="PATH",
            help="Exact skills directory",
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
    config: ConfigDir = None,
    profile: Annotated[
        str | None,
        common_option(
            "--profile",
            help="Install all skills declared by this profile",
            autocompletion=complete_profile,
        ),
    ] = None,
    global_install: Annotated[
        bool,
        common_option(
            "--global",
            help="Install under ~/.agents/skills (outside --profile/-P, also register new sources in global configuration)",
        ),
    ] = False,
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
    """Install selected skills into ./.agents/skills by default. Specify either
    a skill/source input or --profile/-P. Choose at most one of --path, --dir
    and --global. Existing links may be retargeted. Independent directories are
    preserved.

    For a source with multiple skills, select interactively or pass --skill
    or --all. A GitHub tree URL selects one exact skill directory and supplies
    its ref. URL inputs can register sources and fetch missing checkouts. With
    --profile/-P, installs all skills declared by that profile from existing
    checkouts without modifying configuration. A dry run previews without
    network access or writes.

    \b
      hgc skill add hagency-kit:skills/analyze-diff
      hgc skill add owner/repo --skill nested/one -d ./project
      hgc skill add -P dev -d ./project
    """
    require_at_most_one({"--copy": copy, "--link-mode": link_mode})
    require_at_most_one({"--skill": selectors, "--all": all_skills})
    require_at_most_one(
        {"--path": skills_path, "--dir": skills_root, "--global": global_install}
    )
    require_at_most_one({"--root": root, "--config": config})
    if profile is None:
        if skill is None:
            raise typer.BadParameter("specify a skill input or --profile/-P")
        require_at_most_one(
            {"--root": root, "--config": config, "--global": global_install}
        )
    else:
        if skill is not None:
            raise typer.BadParameter("cannot combine a skill argument with --profile")
        require_at_most_one(
            {
                "--profile": profile,
                "--skill": selectors,
                "--all": all_skills,
                "--source-name": source_name,
                "--ref": ref,
            }
        )
    from hagency_cli.commands.skill_ui import QuestionarySkillConflictUI

    add_skills(
        cwd=Path.cwd(),
        ui=QuestionarySkillConflictUI(),
        selectors=tuple(selectors or ()),
        all_skills=all_skills,
        source_name=source_name,
        ref=ref,
        skill=skill,
        skills_path=skills_path,
        skills_root=skills_root,
        global_install=global_install,
        copy=copy,
        link_mode=link_mode,
        config_value=config,
        profile_name=profile,
        root_value=root,
        checkout_dir=checkout_dir,
        dry_run=dry_run,
        progress=render_event,
    )


@aliased_command(
    skill_app,
    "list",
    aliases=("ls",),
    short_help="List local skill references.",
)
@command_errors
def skill_list_cli(
    sources: Annotated[
        list[str] | None,
        common_option(
            "--source",
            help="Source name (repeatable)",
            autocompletion=complete_source,
        ),
    ] = None,
    profile: Annotated[
        str | None,
        common_option(
            "--profile",
            help="Limit to skills selected by a profile",
            autocompletion=complete_profile,
        ),
    ] = None,
    root: WorkspaceRootOption = None,
    config: ConfigDir = None,
    global_scope: GlobalScope = False,
    checkout_dir: Annotated[
        str | None,
        typer.Option(
            "--checkout-dir",
            help="Checkout base for sources without an explicit path",
            autocompletion=complete_directory,
        ),
    ] = None,
) -> None:
    """List locally discoverable skills, one SOURCE:selector per line. Pass a
    reference to hgc skill add. Source and profile filters can be combined.
    Use hgc source sync to obtain a missing checkout.
    """
    skill_list_command(
        source_filters=list(sources or []),
        profile_name=profile,
        root_value=root,
        config_value=config,
        global_scope=global_scope,
        checkout_dir=checkout_dir,
    )

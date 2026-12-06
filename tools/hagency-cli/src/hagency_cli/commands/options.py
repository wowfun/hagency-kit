from typing import Annotated, Any

import typer
from typer.models import OptionInfo

from hagency_cli.commands.completion import complete_directory, complete_profile

SHORT_OPTIONS = {
    "--path": "-p",
    "--port": "-p",
    "--dir": "-d",
    "--root": "-r",
    "--global": "-g",
    "--skill": "-s",
    "--source": "-S",
    "--profile": "-P",
    "--dry-run": "-n",
    "--force": "-f",
    "--config": "-c",
    "--output": "-o",
    "--yes": "-y",
    "--exclude": "-e",
}


def common_option(name: str, **kwargs: Any) -> OptionInfo:
    return typer.Option(name, SHORT_OPTIONS[name], **kwargs)


WorkspaceRootOption = Annotated[
    str | None,
    common_option(
        "--root",
        help="Workspace root (default: nearest local workspace)",
        autocompletion=complete_directory,
    ),
]

ConfigDir = Annotated[
    str | None,
    common_option(
        "--config",
        help="Standalone config directory",
        autocompletion=complete_directory,
    ),
]
GlobalScope = Annotated[
    bool, common_option("--global", help="Use the global configuration node")
]
ProfileOption = Annotated[
    str | None,
    common_option("--profile", help="Profile layer", autocompletion=complete_profile),
]
DryRun = Annotated[
    bool, common_option("--dry-run", help="Preview the requested change")
]

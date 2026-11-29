from __future__ import annotations

import os
import sys
from collections.abc import Sequence

from hagency_cli.app import build_registry, create_app
from hagency_cli.commands.shared import CommandGroup
from hagency_cli.kernel.services import bind_active_services

registry = build_registry()
bind_active_services(registry.services)
app = create_app(registry)


def normalize_legacy_multi_value_options(args: Sequence[str]) -> list[str]:
    if (
        len(args) < 2
        or args[0] not in CommandGroup.command_names(None, "profile")
        or CommandGroup.aliases_for("profile").get(args[1], args[1])
        not in {"add", "update"}
    ):
        return list(args)
    normalized: list[str] = []
    index = 0
    while index < len(args):
        option_token = args[index]
        normalized.append(option_token)
        index += 1
        option, separator, _inline_value = option_token.partition("=")
        if option not in {"-i", "--include", "-e", "--exclude"}:
            continue
        has_value = bool(separator)
        while index < len(args) and not args[index].startswith("-"):
            if has_value:
                normalized.append(option)
            normalized.append(args[index])
            index += 1
            has_value = True
    return normalized


def explicit_completion_shell(args: Sequence[str]) -> str | None:
    for index, arg in enumerate(args):
        if arg == "--":
            break
        option, separator, inline_value = arg.partition("=")
        if option not in {"--install-completion", "--show-completion"}:
            continue
        if separator:
            return inline_value
        if index + 1 < len(args) and not args[index + 1].startswith("-"):
            return args[index + 1]
    return None


def main(args: Sequence[str] | None = None) -> None:
    raw_args = list(sys.argv[1:] if args is None else args)
    completion_shell = explicit_completion_shell(raw_args)
    previous_detection = os.environ.get("_TYPER_COMPLETE_TEST_DISABLE_SHELL_DETECTION")
    if completion_shell is not None:
        # Typer 0.27 exposes shell-valued completion options when automatic
        # shell detection is disabled, which supports --show-completion SHELL.
        os.environ["_TYPER_COMPLETE_TEST_DISABLE_SHELL_DETECTION"] = "1"
    try:
        app(args=normalize_legacy_multi_value_options(raw_args), prog_name="hgc")
    finally:
        if completion_shell is not None:
            if previous_detection is None:
                os.environ.pop("_TYPER_COMPLETE_TEST_DISABLE_SHELL_DETECTION", None)
            else:
                os.environ["_TYPER_COMPLETE_TEST_DISABLE_SHELL_DETECTION"] = (
                    previous_detection
                )

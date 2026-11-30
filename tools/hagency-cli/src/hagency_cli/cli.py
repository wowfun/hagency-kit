from __future__ import annotations

import os
import sys
from collections.abc import Sequence


def __getattr__(name: str):
    if name in {"app", "registry"}:
        from hagency_cli.app import build_registry, create_app

        globals()["registry"] = registry = build_registry()
        globals()["app"] = create_app(registry)
        return globals()[name]
    raise AttributeError(name)


def normalize_legacy_multi_value_options(args: Sequence[str]) -> list[str]:
    from hagency_cli.commands.shared import CommandGroup

    if (
        len(args) < 2
        or args[0] not in CommandGroup.command_names(None, "profile")
        or CommandGroup.aliases_for("profile").get(args[1], args[1])
        not in {"add", "update"}
    ):
        return list(args)
    value_options = {
        "--root",
        "-r",
        "--description",
        "-AS",
        "--add-skill",
        "-RS",
        "--remove-skill",
        "-i",
        "--include",
        "-e",
        "--exclude",
    }
    multi_options = {"-i", "--include", "-e", "--exclude"}
    converted: list[tuple[str | None, str]] = []
    legacy: list[int] = []
    positionals = 0
    index = 2
    while index < len(args):
        token = args[index]
        converted.append((None, token))
        index += 1
        if token == "--":
            converted.extend((None, operand) for operand in args[index:])
            positionals += len(args) - index
            break
        option, equals, _ = token.partition("=")
        if option not in value_options:
            positionals += int(not token.startswith("-"))
            continue
        if not equals and index < len(args) and args[index] != "--":
            converted.append((None, args[index]))
            index += 1
        if option in multi_options:
            while index < len(args) and not args[index].startswith("-"):
                legacy.append(len(converted))
                converted.append((option, args[index]))
                index += 1
    if positionals + len(legacy) <= 1 or positionals > 1:
        return list(args)
    if positionals == 0:
        last = legacy[-1]
        converted[last] = (None, converted[last][1])
    normalized = list(args[:2])
    for option, value in converted:
        if option is not None:
            normalized.append(option)
        normalized.append(value)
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
    from hagency_cli.app import build_registry, create_app
    from hagency_cli.kernel.services import use_app_services

    raw_args = list(sys.argv[1:] if args is None else args)
    completion_shell = explicit_completion_shell(raw_args)
    previous_detection = os.environ.get("_TYPER_COMPLETE_TEST_DISABLE_SHELL_DETECTION")
    if completion_shell is not None:
        # Typer 0.27 exposes shell-valued completion options when automatic
        # shell detection is disabled, which supports --show-completion SHELL.
        os.environ["_TYPER_COMPLETE_TEST_DISABLE_SHELL_DETECTION"] = "1"
    try:
        registry = build_registry()
        try:
            with use_app_services(registry.services):
                create_app(registry)(
                    args=normalize_legacy_multi_value_options(raw_args), prog_name="hgc"
                )
        finally:
            registry.dispose_all()
    finally:
        if completion_shell is not None:
            if previous_detection is None:
                os.environ.pop("_TYPER_COMPLETE_TEST_DISABLE_SHELL_DETECTION", None)
            else:
                os.environ["_TYPER_COMPLETE_TEST_DISABLE_SHELL_DETECTION"] = (
                    previous_detection
                )

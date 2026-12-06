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
                create_app(registry)(args=raw_args, prog_name="hgc")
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

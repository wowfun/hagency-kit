from __future__ import annotations

import inspect
import io
import os
import sys
from functools import wraps
from typing import get_type_hints

import typer

# Typer 0.27 vendors Click and raises this exception even without a top-level click package.
from typer._click.core import Command, Context
from typer._click.exceptions import ClickException
from typer._click.formatting import HelpFormatter, join_options
from typer._click.globals import get_current_context
from typer.core import TyperCommand, TyperGroup

from hagency_cli.kernel.capabilities import SERVICE_ERRORS
from hagency_cli.kernel.contributions import SERVICE_COMMANDS, CommandSet
from hagency_cli.kernel.errors import ErrorRenderContext, ErrorRendererRegistry
from hagency_cli.kernel.services import Services, active_services, use_app_services
from hagency_cli.workspace.errors import WorkspaceError
from hagency_cli.workspace.events import OperationEvent, Severity

_EMPTY_COMMANDS = CommandSet()


def get_command_set() -> CommandSet:
    commands = active_services().get(SERVICE_COMMANDS)
    return commands if isinstance(commands, CommandSet) else _EMPTY_COMMANDS


def render_command_error(
    error: Exception, context: ErrorRenderContext | None = None
) -> str:
    renderers = active_services().get(SERVICE_ERRORS)
    if isinstance(renderers, ErrorRendererRegistry):
        return renderers.render(error, context)
    return str(error)


def diagnostic(message: str, severity: Severity) -> None:
    color = sys.stderr.isatty() and "NO_COLOR" not in os.environ
    typer.secho(
        message,
        file=sys.stderr,
        fg="yellow" if severity == "warning" else "red",
        color=color,
    )


def die(message: str) -> None:
    diagnostic(f"Error: {message}", "error")
    raise typer.Exit(1)


def render_event(event: OperationEvent) -> None:
    if event.severity:
        diagnostic(event.message, event.severity)
    else:
        print(event.message, file=sys.stderr if event.stderr else sys.stdout)


def _active_command_path() -> tuple[str, ...]:
    ctx = get_current_context(silent=True)
    raw: list[str] = []
    while ctx is not None and ctx.parent is not None:
        if ctx.info_name:
            raw.append(ctx.info_name)
        ctx = ctx.parent
    raw.reverse()
    canonical: list[str] = []
    group: str | None = None
    for index, name in enumerate(raw):
        resolved = (
            CommandGroup.aliases_for(group).get(name, name) if index <= 1 else name
        )
        canonical.append(resolved)
        group = resolved
    return tuple(canonical)


def command_errors(fn):
    @wraps(fn)
    def invoke(*args, **kwargs):
        try:
            return fn(*args, **kwargs)
        except WorkspaceError as exc:
            values = inspect.signature(fn).bind(*args, **kwargs).arguments
            context = ErrorRenderContext(
                command_path=_active_command_path(), params=values
            )
            die(render_command_error(exc, context))

    invoke.__annotations__ = get_type_hints(fn, include_extras=True)
    return invoke


def require_at_most_one(options: dict[str, object]) -> None:
    selected = [name for name, value in options.items() if value not in (None, False)]
    if len(selected) > 1:
        raise typer.BadParameter(
            f"options are mutually exclusive: {', '.join(selected)}"
        )


def _format_parameters(
    command: Command, ctx: Context, formatter: HelpFormatter
) -> None:
    arguments = []
    options = []
    for param in command.get_params(ctx):
        record = param.get_help_record(ctx)
        if record is None:
            continue
        if param.param_type_name == "argument":
            arguments.append(record)
            continue
        label, description = record
        # Typer sorts short names first. Change just the alias list, keeping its
        # metavar, flag pairs, defaults, ranges and help text intact.
        for names in (param.opts, param.secondary_opts):
            if len(names) > 1:
                original, _ = join_options(names)
                ordered = sorted(names, key=lambda name: not name.startswith("--"))
                label = label.replace(original, ", ".join(ordered), 1)
        options.append((label, description))
    for title, rows in (("Arguments", arguments), ("Options", options)):
        if rows:
            with formatter.section(title):
                formatter.write_dl(rows)


class _Command(TyperCommand):
    def invoke(self, ctx):
        from hagency_cli.workspace.discovery import ensure_global_config

        if "global_scope" in ctx.params or "global_install" in ctx.params:
            require_at_most_one(
                {
                    "--root": ctx.params.get("root"),
                    "--config": ctx.params.get("config"),
                    "--global": ctx.params.get("global_scope")
                    or ctx.params.get("global_install"),
                }
            )
        # Config init itself decides whether its target is the global node.
        if not ctx.resilient_parsing and _active_command_path() != ("config", "init"):
            try:
                ensure_global_config()
            except WorkspaceError as exc:
                die(str(exc))
        return super().invoke(ctx)

    def format_options(self, ctx, formatter) -> None:
        _format_parameters(self, ctx, formatter)


class _App(typer.Typer):
    """Use the hgc help layout for leaf commands as well as groups."""

    def command(self, name=None, *, cls=None, **kwargs):
        return super().command(name, cls=cls or _Command, **kwargs)


class CommandGroup(TyperGroup):
    """Group registered command aliases in help without hiding them from completion."""

    @classmethod
    def aliases_for(cls, group: str | None) -> dict[str, str]:
        return get_command_set().aliases_for(group)

    @classmethod
    def command_names(cls, group: str | None, name: str) -> tuple[str, ...]:
        return get_command_set().command_names(group, name)

    hgc_services: Services | None = None

    def get_params(self, ctx):
        params = super().get_params(ctx)
        if ctx.parent is None:
            # Both completion entry points emit a script. Sourcing or installing
            # it is the shell owner's choice; parsing must not edit their rc file.
            show = next((p for p in params if p.name == "show_completion"), None)
            install = next((p for p in params if p.name == "install_completion"), None)
            if show is not None and install is not None:
                install.callback = show.callback
                install.help = "Print the completion script for installation."
        return params

    def format_options(self, ctx, formatter) -> None:
        _format_parameters(self, ctx, formatter)
        self.format_commands(ctx, formatter)

    def main(self, *args, standalone_mode=True, **kwargs):
        with use_app_services(self.hgc_services):
            return self._invoke(*args, standalone_mode=standalone_mode, **kwargs)

    def _invoke(self, *args, standalone_mode=True, **kwargs):
        # Let Typer format usage and hints, styling only the diagnostic itself.
        try:
            result = super().main(*args, standalone_mode=False, **kwargs)
        except ClickException as exc:
            if not standalone_mode:
                raise
            output = io.StringIO()
            exc.show(file=output)
            rendered = output.getvalue()
            message = f"Error: {exc.format_message()}"
            if rendered.endswith(message + "\n"):
                sys.stderr.write(rendered.removesuffix(message + "\n"))
                diagnostic(message, "error")
            else:
                sys.stderr.write(rendered)
            raise SystemExit(exc.exit_code) from None
        except typer.Abort:
            if not standalone_mode:
                raise
            diagnostic("Aborted!", "error")
            raise SystemExit(1) from None
        if standalone_mode:
            raise SystemExit(result if isinstance(result, int) else 0)
        return result

    def format_commands(self, ctx, formatter) -> None:
        commands = {
            name: command
            for name in self.list_commands(ctx)
            if (command := self.get_command(ctx, name)) is not None
            and not command.hidden
        }
        group_key = None if ctx.parent is None else ctx.info_name
        root = ctx.find_root().command
        with use_app_services(getattr(root, "hgc_services", None)):
            aliases = {
                alias: name
                for alias, name in self.aliases_for(group_key).items()
                if alias in commands and name in commands
            }
            rows = []
            if ctx.parent is None:
                order = {item.name: item.order for item in get_command_set()}
                commands = dict(
                    sorted(commands.items(), key=lambda pair: order.get(pair[0], 100))
                )
        for name, command in commands.items():
            if name in aliases:
                continue
            label = ", ".join(
                [name, *(alias for alias, target in aliases.items() if target == name)]
            )
            rows.append((label, command))
        if rows:
            limit = formatter.width - 6 - max(len(label) for label, _ in rows)
            with formatter.section("Commands"):
                formatter.write_dl(
                    [
                        (label, command.get_short_help_str(limit))
                        for label, command in rows
                    ]
                )


def make_app(
    *, help_text: str, add_completion: bool, services: Services | None = None
) -> typer.Typer:
    group = CommandGroup
    if services is not None:

        class AppCommandGroup(CommandGroup):
            hgc_services = services

        group = AppCommandGroup
    app = _App(
        cls=group,
        help=help_text,
        add_completion=add_completion,
        context_settings={"help_option_names": ["--help", "-h"]},
        rich_markup_mode=None,
        pretty_exceptions_enable=False,
        no_args_is_help=False,
    )
    setattr(app, "_hgc_subcommand_aliases", [])
    return app


def subcommand_aliases_of(app: typer.Typer) -> tuple[tuple[str, str], ...]:
    return tuple(getattr(app, "_hgc_subcommand_aliases", ()))


def aliased_command(
    app: typer.Typer,
    name: str,
    *,
    aliases: tuple[str, ...] = (),
    short_help: str,
):
    recorded: list[tuple[str, str]] = getattr(app, "_hgc_subcommand_aliases")
    for alias in aliases:
        recorded.append((alias, name))

    def register(callback):
        for command in (name, *aliases):
            app.command(
                command,
                short_help=short_help if command == name else f"Alias for {name}.",
            )(callback)
        return callback

    return register

from __future__ import annotations

from collections.abc import Iterator
from dataclasses import dataclass

from hagency_cli.kernel.registration import append_registration, record_undo

SERVICE_COMMANDS = "commands"


@dataclass(frozen=True)
class CommandContribution:
    """One command group or leaf command contributed to the root CLI tree."""

    name: str
    target: object
    aliases: tuple[str, ...] = ()
    short_help: str | None = None
    subcommand_aliases: tuple[tuple[str, str], ...] = ()
    order: int = 100

    @property
    def alias_help(self) -> str:
        return f"Alias for {self.name}."


class CommandSet:
    """Ordered, conflict-checked collection of command contributions and aliases."""

    def __init__(self) -> None:
        self._items: list[CommandContribution] = []
        self._root_names: set[str] = set()
        self._root_aliases: dict[str, str] = {}
        self._group_aliases: dict[str, dict[str, str]] = {}

    def add(self, contribution: CommandContribution) -> None:
        for name in (contribution.name, *contribution.aliases):
            if name in self._root_names:
                raise ValueError(f"duplicate command name: {name}")
        for alias in contribution.aliases:
            if alias == contribution.name:
                raise ValueError(f"command alias matches canonical name: {alias}")

        scoped: dict[str, str] = {}
        for alias, target in contribution.subcommand_aliases:
            if alias == target:
                raise ValueError(
                    f"subcommand alias matches canonical name in {contribution.name}: {alias}"
                )
            if alias in scoped:
                raise ValueError(
                    f"duplicate subcommand alias in {contribution.name}: {alias}"
                )
            scoped[alias] = target

        names = (contribution.name, *contribution.aliases)

        def remove_names():
            self._root_names.difference_update(names)
            for alias in contribution.aliases:
                self._root_aliases.pop(alias, None)
            self._group_aliases.pop(contribution.name, None)

        record_undo(remove_names)
        self._root_names.update(names)
        for alias in contribution.aliases:
            self._root_aliases[alias] = contribution.name
        if scoped:
            self._group_aliases[contribution.name] = scoped
        append_registration(self._items, contribution)

    def canonical_group(self, group: str | None) -> str | None:
        if group is None:
            return None
        return self._root_aliases.get(group, group)

    def aliases_for(self, group: str | None) -> dict[str, str]:
        if group is None:
            return dict(self._root_aliases)
        canonical = self.canonical_group(group)
        if canonical is None:
            return {}
        return dict(self._group_aliases.get(canonical, {}))

    def command_names(self, group: str | None, name: str) -> tuple[str, ...]:
        aliases = self.aliases_for(group)
        return (
            name,
            *(alias for alias, target in aliases.items() if target == name),
        )

    def __iter__(self) -> Iterator[CommandContribution]:
        return iter(sorted(self._items, key=lambda item: item.order))

    def __len__(self) -> int:
        return len(self._items)

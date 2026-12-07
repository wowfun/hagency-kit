from __future__ import annotations

import time
import unicodedata
from datetime import datetime
from typing import Annotated

import typer

from hagency_cli.workspace.health import CheckReport, age_days

StaleDays = Annotated[
    int | None,
    typer.Option("--stale-days", min=0, help="Warn on dates older than DAYS"),
]
Strict = Annotated[bool, typer.Option("--strict", help="Also exit 1 for warnings")]


def date_cell(timestamp: float | None) -> str:
    if timestamp is None:
        return "-"
    return f"{datetime.fromtimestamp(timestamp):%Y-%m-%d} ({age_days(timestamp, time.time())}d)"


def show_check(
    headers: tuple[str, ...], cells_for, report: CheckReport, strict: bool
) -> None:
    if not report.items:
        print(f"No {headers[0].lower()}s to check.")
        return

    def width(text):
        return sum(
            2 if unicodedata.east_asian_width(char) in {"F", "W"} else 1
            for char in text
            if unicodedata.category(char) not in {"Mn", "Me", "Cf"}
        )

    rows = [cells_for(item) for item in report.items]
    widths = [max(map(width, column)) for column in zip(headers, *rows, strict=True)]

    def line(cells):
        return "  ".join(
            value + " " * (size - width(value))
            for value, size in zip(cells, widths, strict=True)
        ).rstrip()

    print(line(headers))
    shown_source_findings = set()
    for item, cells in zip(report.items, rows, strict=True):
        print(line(cells))
        for finding in item.findings:
            if finding.source_scope:
                if finding in shown_source_findings:
                    continue
                shown_source_findings.add(finding)
            print(f"    {finding.severity}: {finding.status}: {finding.detail}")
        if item.hint:
            print(f"    hint: {item.hint}")
    errors = sum(item.severity == "error" for item in report.items)
    warnings = sum(
        any(f.severity == "warning" for f in item.findings) for item in report.items
    )
    print(
        f"Checked {len(rows)} entries: {errors} with errors, {warnings} with warnings."
    )
    if errors or (strict and warnings):
        raise typer.Exit(1)

"""Findings shared by read-only skill and tool checks."""

from __future__ import annotations

from dataclasses import dataclass
from typing import Generic, Literal, TypeVar


@dataclass(frozen=True)
class Finding:
    status: str
    detail: str
    source_scope: str | None = None

    @property
    def severity(self) -> Literal["warning", "error"]:
        if self.status in {
            "deprecated",
            "shallow",
            "ahead",
            "behind",
            "diverged",
            "stale",
            "shadowed",
            "not-on-path",
            "outdated",
            "upstream-unknown",
        }:
            return "warning"
        return "error"


@dataclass(frozen=True, kw_only=True)
class CheckedItem:
    name: str
    findings: tuple[Finding, ...] = ()
    healthy_status: str = "ok"
    hint: str | None = None

    @property
    def status(self) -> str:
        for finding in self.findings:
            if finding.severity == "error":
                return finding.status
        return self.findings[0].status if self.findings else self.healthy_status

    @property
    def severity(self) -> str:
        if any(f.severity == "error" for f in self.findings):
            return "error"
        return "warning" if self.findings else "ok"


Item = TypeVar("Item", bound=CheckedItem)


@dataclass(frozen=True)
class CheckReport(Generic[Item]):
    items: tuple[Item, ...]

    @property
    def has_errors(self) -> bool:
        return any(item.severity == "error" for item in self.items)

    @property
    def has_warnings(self) -> bool:
        return any(
            f.severity == "warning" for item in self.items for f in item.findings
        )


def age_days(timestamp: float, now: float) -> int:
    return max(0, int((now - timestamp) // 86400))


def stale_date(
    label: str, timestamp: float | None, days: int | None, now: float
) -> list[Finding]:
    if timestamp is not None and days is not None and now - timestamp > days * 86400:
        return [Finding("stale", f"{label} is older than {days} days")]
    return []

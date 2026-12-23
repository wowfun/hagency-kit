"""Edit a source's selection rules without expanding wildcards into snapshots."""

from __future__ import annotations

from pathlib import Path

from hagency_cli.workspace.errors import fail
from hagency_cli.workspace.selections import require_string_list
from hagency_cli.workspace.skills import (
    SKIP_DISCOVERY_DIRS,
    SkillScan,
    is_archived_location,
    resolve_selector,
    validate_skill_selector,
)


class SelectionRules:
    def __init__(self, name: str, scan: SkillScan | None):
        self.name = name
        self.scan = scan
        self._paths: dict[str, tuple[Path, ...]] = {}

    def paths(self, selector: str) -> tuple[Path, ...]:
        if selector not in self._paths:
            assert self.scan is not None
            source = self.scan.source
            path = validate_skill_selector(source, selector)
            if not self.scan.contains(path):
                fail(
                    f"selector {selector!r} is outside the discovery scope of {self.name}"
                )
            matches = ()
            if (
                not path.exists()
                and Path(selector).name == selector
                and source.path.is_dir()
            ):
                matches = tuple(
                    p.resolve() for p in self.scan.active if p.name == selector
                )
            self._paths[selector] = matches or (path.resolve(),)
        return self._paths[selector]

    def canonical(self, selector: str, *, remove: bool) -> str:
        if selector == "*" or self.scan is None:
            return selector
        paths = self.paths(selector)
        if len(paths) > 1:
            choices = ", ".join(p.relative_to(self.scan.root).as_posix() for p in paths)
            fail(
                f"ambiguous selector {self.name}:{selector}; use an exact path: {choices}"
            )
        if not remove and self.scan.source.path.is_dir():
            resolve_selector(
                self.scan.source, selector, scan=self.scan, allow_name_conflicts=True
            )
        return paths[0].relative_to(self.scan.root).as_posix()

    @staticmethod
    def _contains(parent: Path, child: Path, *, wildcard: bool = False) -> bool:
        return parent == child or (
            child.is_relative_to(parent)
            and (wildcard or not (parent / "SKILL.md").is_file())
            and SKIP_DISCOVERY_DIRS.isdisjoint(child.relative_to(parent).parts)
            and not is_archived_location(child)
        )

    def covers(self, outer: str, inner: str) -> bool:
        if outer == inner:
            return True
        if self.scan is None or inner == "*":
            return False
        children = self.paths(inner)
        if outer == "*":
            return all(
                not is_archived_location(p)
                and self._contains(self.scan.root, p, wildcard=True)
                for p in children
            )
        return all(
            any(self._contains(p, child) for p in self.paths(outer))
            for child in children
        )

    def overlaps(self, left: str, right: str) -> bool:
        if self.covers(left, right) or self.covers(right, left):
            return True
        if self.scan is None or "*" in (left, right):
            return False
        return any(
            self._contains(a, b) or self._contains(b, a)
            for a in self.paths(left)
            for b in self.paths(right)
        )

    def selects(self, entry: dict | None, selector: str) -> bool:
        """Whether *entry* currently selects the skill at an exact *selector*."""
        if entry is None or entry.get("enabled") is False:
            return False
        include = require_string_list(
            entry.get("include", []), field="include", source_name=self.name
        )
        exclude = require_string_list(
            entry.get("exclude", []), field="exclude", source_name=self.name
        )
        included = (
            any(self.covers(s, selector) for s in include)
            if include
            else (True if self.scan is None else self.covers("*", selector))
        )
        return included and not any(self.covers(s, selector) for s in exclude)

    def change(
        self,
        entry: dict | None,
        selector: str,
        *,
        remove: bool,
        exact_url: bool = False,
    ) -> dict | None:
        if remove and (entry is None or selector == "*"):
            return None
        # Exact stored names can be cleaned even after they disappear or become ambiguous.
        explicit = require_string_list(
            (entry or {}).get("include", []), field="include", source_name=self.name
        )
        excluded = require_string_list(
            (entry or {}).get("exclude", []), field="exclude", source_name=self.name
        )
        if exact_url:
            path = validate_skill_selector(self.scan.source, selector)
            if not self.scan.contains(path):
                fail(
                    f"selector {selector!r} is outside the discovery scope of {self.name}"
                )
            selector = path.relative_to(self.scan.source.path).as_posix()
        elif not (remove and selector in (*explicit, *excluded)):
            selector = self.canonical(selector, remove=remove)
        if entry is None:
            return {"include": [selector]}
        included = explicit or ["*"]
        if remove:
            keep = [s for s in included if not self.covers(selector, s)]
            if not keep:
                return None
            missing = self.scan is None or (
                self.scan.source.path.is_dir()
                and not any(
                    (p / "SKILL.md").is_file()
                    or (p.is_dir() and self.scan.paths_under(p))
                    for p in self.paths(selector)
                )
            )
            if missing or not any(self.overlaps(s, selector) for s in keep):
                remaining = [s for s in excluded if not self.covers(selector, s)]
            elif any(self.covers(s, selector) for s in excluded):
                remaining = excluded
            else:
                remaining = [s for s in excluded if not self.covers(selector, s)] + [
                    selector
                ]
        else:
            remaining = [s for s in excluded if not self.covers(selector, s)]
            for other in remaining:
                if self.overlaps(other, selector):
                    fail(
                        f"{self.name}:{selector} is covered by broader exclusion {other!r}; narrow that rule first"
                    )
            keep = (
                included
                if any(self.covers(s, selector) for s in included)
                else [*included, selector]
            )
        result = dict(entry)
        if keep != included:
            result["include"] = keep
        if remaining != excluded:
            result["exclude"] = remaining
        return result

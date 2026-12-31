from __future__ import annotations

import os
import queue
import re
import shlex
import shutil
import sqlite3
import subprocess
import sys
import threading
import time
import zipfile
from collections import defaultdict, deque
from collections.abc import Sequence
from contextlib import nullcontext
from dataclasses import dataclass
from functools import cache
from pathlib import Path
from typing import NoReturn

from packaging.utils import canonicalize_name

from hagency_cli.kernel.capabilities import (
    SERVICE_TOOL_INSTALLERS,
    ToolChangeRequest,
    ToolInstallerBackend,
    ToolInstallerKind,
    ToolInstallerRegistry,
)
from hagency_cli.kernel.services import active_services
from hagency_cli.paths import expand_path
from hagency_cli.workspace import ffmpeg_portable, tool_native, tool_packages
from hagency_cli.workspace.errors import WorkspaceError, fail
from hagency_cli.workspace.events import Progress, emit_event
from hagency_cli.workspace.health import CheckedItem, CheckReport, Finding, stale_date
from hagency_cli.workspace.tool_catalog import (
    LANGUAGE_METHODS,
    METHODS,
    Status,
    Tool,
    catalog,
    probe,
    resolve_tool_order,
    select_tools,
    upstream_version,
)
from hagency_cli.workspace.tool_process import node_script
from hagency_cli.workspace.tool_state import (
    InvalidReceipt,
    Receipt,
    directory_lock,
    list_receipts,
    publish,
    receipts,
    release_installation,
    remember,
    tool_lock,
    windows_root,
)


@dataclass(frozen=True)
class Target:
    method: str
    root: Path | None
    entry: Path | None

    @property
    def location(self) -> str:
        return str(self.root or self.entry or "manager global directory")


_POST_INSTALL_TIMEOUT = 20 * 60


class PostInstallRun:
    def __init__(
        self,
        *,
        tool: Tool,
        installed: Path,
        argv: tuple[str, ...],
        child: subprocess.Popen,
        interactive_tty: bool,
        progress: Progress | None,
        reused: bool,
        retry_options: Sequence[str] | None,
    ) -> None:
        self.tool = tool
        self.installed = installed
        self.argv = argv
        self.child = child
        self.interactive_tty = interactive_tty
        self.progress = progress
        self.reused = reused
        self.retry_options = retry_options
        self._stopped = threading.Event()
        self._reader_started = False

    def close(self) -> None:
        self._stopped.set()
        if self.child.poll() is None:
            self.child.kill()
            self.child.wait()
        if not self._reader_started:
            for stream in (self.child.stdout, self.child.stderr):
                if stream is not None and not stream.closed:
                    stream.close()

    def _wait_stream(self, timeout: float) -> tuple[int, str]:
        output: queue.Queue[str | None] = queue.Queue(maxsize=64)

        def enqueue(line: str | None) -> None:
            while not self._stopped.is_set():
                try:
                    output.put(line, timeout=0.1)
                    return
                except queue.Full:
                    continue

        def read_output() -> None:
            try:
                assert self.child.stdout is not None
                with self.child.stdout as stream:
                    for line in iter(lambda: stream.readline(8192), ""):
                        if self._stopped.is_set():
                            break
                        enqueue(line.rstrip("\r\n"))
            finally:
                enqueue(None)

        self._reader_started = True
        threading.Thread(target=read_output, daemon=True).start()
        deadline = time.monotonic() + timeout
        tail: deque[str] = deque(maxlen=12)
        while True:
            try:
                line = output.get(timeout=max(0.0, deadline - time.monotonic()))
            except queue.Empty:
                raise subprocess.TimeoutExpired(list(self.argv), timeout) from None
            if line is None:
                break
            emit_event(self.progress, line, error=True)
            tail.append(line[-2000:])
            if time.monotonic() >= deadline:
                raise subprocess.TimeoutExpired(list(self.argv), timeout)
        code = self.child.wait(timeout=max(0.0, deadline - time.monotonic()))
        return code, "\n".join(tail).strip()

    def wait(self, timeout: float = _POST_INSTALL_TIMEOUT) -> None:
        try:
            if self.interactive_tty:
                code = self.child.wait(timeout=timeout)
                detail = ""
            elif self.progress is not None:
                code, detail = self._wait_stream(timeout)
            else:
                stdout, stderr = self.child.communicate(timeout=timeout)
                code = self.child.returncode
                detail = (stderr or stdout or "").strip()
        except (OSError, subprocess.TimeoutExpired) as exc:
            self.close()
            _fail_post_install(
                self.tool,
                self.installed,
                reused=self.reused,
                retry_options=self.retry_options,
                detail=f"cannot run {self.argv[0]}: {exc}",
            )
        if code:
            message = f"{shlex.join(self.argv)} exited {code}" + (
                f": {detail}" if detail else ""
            )
            _fail_post_install(
                self.tool,
                self.installed,
                reused=self.reused,
                retry_options=self.retry_options,
                detail=message,
            )


def _bounded_entry(entry: Path | None, root: Path | None) -> Path | None:
    return (
        entry if entry and (not root or entry.absolute().is_relative_to(root)) else None
    )


def _owned_by_backend(
    backend: ToolInstallerBackend, tool: Tool, root: Path | None
) -> Path | None:
    if backend.owned_entry is None:
        return None
    return _bounded_entry(backend.owned_entry(tool, root), root)


def _verify_portable_recorded(
    tool: Tool,
    root: Path | None,
    entry: Path,
    checksum: str | None,
    action: str,
) -> None:
    if (
        not root
        or entry != ffmpeg_portable.destination(root)
        or not ffmpeg_portable.supports(tool)
    ):
        fail(
            f"portable installation no longer matches the declaration; use hgc tool uninstall {tool.name} --forget"
        )
    if action != "uninstall":
        ffmpeg_portable.verify_destination(entry, checksum)


def build_default_tool_installers() -> ToolInstallerRegistry:
    registry = ToolInstallerRegistry()
    for method in sorted(LANGUAGE_METHODS):
        registry.register(
            ToolInstallerBackend(
                name=method,
                kind=ToolInstallerKind.LANGUAGE,
                is_available=lambda m=method: bool(shutil.which(m)),
                owned_entry=lambda tool, root, m=method: tool_packages.owned_entry(
                    tool, m, root
                ),
                apply_change=lambda req, m=method: _apply_language_change(req, m),
                supports_custom_root=True,
                compatible_version=lambda tool, m=method: (
                    tool_packages.compatible_version(tool, m)
                ),
                has_extras=tool_packages.uv_has_extras if method == "uv" else None,
            )
        )
    for method in sorted(METHODS - LANGUAGE_METHODS):
        executable = "apt-get" if method == "apt" else method
        registry.register(
            ToolInstallerBackend(
                name=method,
                kind=ToolInstallerKind.NATIVE,
                is_available=lambda exe=executable: bool(shutil.which(exe)),
                owned_entry=lambda tool, _root, m=method: tool_native.owned_entry(
                    tool, m
                ),
                compatible_version=lambda tool, m=method: tool_native.compatible(
                    tool, m
                ),
                apply_change=lambda req, m=method: _apply_native_change(req, m),
                supports_custom_root=(method == "winget"),
                reuses_matching_version=(method in {"winget", "brew"}),
            )
        )
    registry.register(
        ToolInstallerBackend(
            name="portable",
            kind=ToolInstallerKind.PORTABLE,
            is_available=lambda: True,
            supports_tool=ffmpeg_portable.supports,
            compatible_version=ffmpeg_portable.compatible_version,
            apply_change=_apply_portable_change,
            verify_recorded=_verify_portable_recorded,
        )
    )
    return registry


def _apply_language_change(
    req: ToolChangeRequest, method: str
) -> tuple[Path | None, str | None]:
    tool_packages.change_package(
        req.tool,
        method,
        req.root,
        req.action,
        req.args,
        req.detected_version,
        progress=req.progress,
    )
    return _bounded_entry(
        tool_packages.owned_entry(req.tool, method, req.root), req.root
    ), None


def _apply_native_change(
    req: ToolChangeRequest, method: str
) -> tuple[Path | None, str | None]:
    tool_native.change_native(
        req.tool,
        method,
        req.root,
        req.action,
        req.resolved_version,
        req.args,
        installed=bool(req.entry),
        progress=req.progress,
    )
    return _bounded_entry(tool_native.owned_entry(req.tool, method), req.root), None


def _apply_portable_change(
    req: ToolChangeRequest,
) -> tuple[Path | None, str | None]:
    if req.args:
        fail("the portable FFmpeg downloader has no package-manager arguments")
    path = ffmpeg_portable.destination(req.root)
    checksum = ffmpeg_portable.change_portable(
        req.tool,
        path,
        req.checksum,
        req.action == "uninstall",
        already_verified=req.checksum is not None,
    )
    return path if path.is_file() else None, checksum


def _active_installers() -> ToolInstallerRegistry:
    installers = active_services().get(SERVICE_TOOL_INSTALLERS)
    if not isinstance(installers, ToolInstallerRegistry):
        fail("no tool installers registered")
    return installers


def same_entry(left: Path | None, right: Path | None) -> bool:
    return bool(
        left and right and left.is_file() and right.is_file() and left.samefile(right)
    )


def active_path(tool: Tool) -> Path | None:
    found = shutil.which(tool.command)
    return Path(found).absolute() if found else None


@dataclass(frozen=True)
class ToolListEntry:
    tool: Tool
    records: tuple[Receipt | InvalidReceipt, ...]


def _read_records(tools: Sequence[Tool]) -> dict[str, list[Receipt | InvalidReceipt]]:
    by_name = defaultdict(list)
    if not tools:
        return by_name
    try:
        with receipts(write=False) as db:
            for record in list_receipts(db, [tool.name for tool in tools]):
                by_name[record.name].append(record)
    except (OSError, sqlite3.Error) as exc:
        raise WorkspaceError(f"cannot read tool receipts: {exc}") from exc
    return by_name


def list_tools(
    root: Path | str | None = None,
    profile: str | None = None,
    name: str | None = None,
    **scope,
) -> tuple[ToolListEntry, ...]:
    tools = select_tools(catalog(root, profile, **scope), name)
    records = _read_records(tools)
    return tuple(
        ToolListEntry(tool, tuple(records.get(tool.name, ()))) for tool in tools
    )


@dataclass(frozen=True)
class ToolCheckItem(CheckedItem):
    path: Path | None = None
    version: str | None = None
    modified_at: float | None = None
    method: str | None = None
    upstream: str | None = None


ToolCheckReport = CheckReport[ToolCheckItem]


def _receipt_findings(tool, record, backend):
    path = Path(record.path)
    root = Path(record.root) if record.root else None
    if not path.is_file():
        return [
            Finding(
                "receipt-missing",
                f"recorded executable does not exist: {path}",
            )
        ]
    if (
        not backend
        or tool.package.partition("[")[0] != record.package.partition("[")[0]
        or (root and not path.absolute().is_relative_to(root))
        or (
            backend.kind != ToolInstallerKind.PORTABLE
            and record.method not in tool.methods
        )
    ):
        return [
            Finding(
                "config-drift",
                f"declaration no longer matches {record.method}:{record.package}",
            )
        ]
    if backend.kind is ToolInstallerKind.PORTABLE:
        if (
            not root
            or not ffmpeg_portable.supports(tool)
            or path != ffmpeg_portable.destination(root)
        ):
            return [Finding("config-drift", f"unexpected portable destination: {path}")]
        try:
            ffmpeg_portable.verify_destination(path, record.checksum)
        except WorkspaceError as exc:
            return [Finding("checksum-mismatch", str(exc))]
    elif not same_entry(_owned_by_backend(backend, tool, root), path):
        return [Finding("ownership-lost", f"{record.method} does not own {path}")]
    return []


def _inspect_tool(
    tool,
    record,
    target,
    active,
    backend,
    lookup_upstream,
    stale_days,
    now,
    *,
    owned=False,
):
    path = target.entry
    findings = []
    modified = None
    version = upstream = None
    try:
        if record:
            findings.extend(_receipt_findings(tool, record, backend))
        if path and path.is_file():
            modified = path.stat().st_mtime
        # Never execute a binary that failed its ownership or checksum verification.
        if not findings:
            result = probe(tool, path) if path else Status(None, None, "missing")
            version = str(result.version) if result.version is not None else None
            if result.status != "available":
                findings.append(
                    Finding(
                        result.status,
                        f"{tool.command}; configured_version: {tool.version or '*'}",
                    )
                )
            if (
                path
                and tool.extras
                and not (
                    backend
                    and backend.has_extras
                    and (record or owned)
                    and backend.has_extras(tool, target.root)
                )
            ):
                findings.append(Finding("extras-missing", f"requires {tool.package}"))
        if (
            (record or target.root)
            and modified is not None
            and not same_entry(path, active)
        ):
            findings.append(
                Finding(
                    "shadowed" if active else "not-on-path",
                    f"PATH selects {active}" if active else "not selected by PATH",
                )
            )
        findings.extend(stale_date("Modified", modified, stale_days, now))
    except (OSError, ValueError, WorkspaceError) as exc:
        findings.append(Finding("unavailable", str(exc)))
    if lookup_upstream is not None:
        upstream, issue = lookup_upstream(tool, target.method)
        if issue:
            findings.append(issue)
        else:
            detected = upstream_version(version or "")
            candidate = upstream_version(upstream)
            if candidate is not None and detected is not None and candidate > detected:
                findings.append(
                    Finding(
                        "outdated",
                        f"{upstream} is available via {backend.name}",
                    )
                )
    return ToolCheckItem(
        name=tool.name,
        findings=tuple(findings),
        version=version,
        path=path,
        method=target.method or None,
        upstream=upstream,
        modified_at=modified,
    )


def _unrecorded_target(tool, explicit, active, installers, remote):
    path = active if explicit is None else None
    if not (explicit or remote or tool.extras):
        return Target("", None, path), False
    available = installers.available_backends(tool.methods)
    for backend in available:
        if (
            explicit
            and backend.kind is ToolInstallerKind.NATIVE
            and not backend.supports_custom_root
        ):
            continue
        try:
            entry = _owned_by_backend(backend, tool, explicit)
        except (OSError, ValueError, WorkspaceError):
            if explicit or tool.extras:
                raise
            # Ownership was only used to choose an upstream lookup. A broken
            # manager must not prevent probing the active executable.
            continue
        if entry and (explicit or same_entry(entry, active)):
            return Target(backend.name, explicit, entry), True
    if explicit:
        found = shutil.which(
            tool.command, path=os.pathsep.join(map(str, (explicit / "bin", explicit)))
        )
        path = _bounded_entry(Path(found).absolute(), explicit) if found else None
        if path is None:
            path = _bounded_entry(active, explicit)
    method = available[0].name if available and (remote or tool.extras) else ""
    if not method and remote and ffmpeg_portable.supports(tool):
        method = "portable"
    return Target(method, explicit, path), False


def _needs_unrecorded_check(records, active, explicit) -> bool:
    if not records:
        return True
    if explicit or not active:
        return False
    # An invalid receipt could refer to the active binary: do not execute it.
    return not any(
        isinstance(r, InvalidReceipt) or same_entry(Path(r.path), active)
        for r in records
    )


def _outside_native_install_dir(tool, target, active, installers) -> bool:
    if not target.root or target.entry:
        return False
    methods = [installers.get(m) for m in tool.methods]
    return all(b.kind is ToolInstallerKind.NATIVE for b in methods) and (
        active is not None or all(not b.supports_custom_root for b in methods)
    )


def check_tools(
    root: Path | str | None = None,
    profile: str | None = None,
    names: Sequence[str] | None = None,
    *,
    install_dir: str | None = None,
    remote: bool = False,
    stale_days: int | None = None,
    include_deps: bool = True,
    **scope,
) -> ToolCheckReport:
    declarations = catalog(root, profile, **scope)
    selected = resolve_tool_order(declarations, names, include_deps=include_deps)
    records = _read_records(selected)
    explicit = expand_path(install_dir, Path.cwd()).resolve() if install_dir else None
    installers = _active_installers()

    @cache
    def latest(tool, method):
        backend = installers.get(method)
        if not backend or not backend.compatible_version:
            return None, Finding(
                "upstream-unknown",
                "no available installer provides upstream version metadata",
            )
        try:
            release = backend.compatible_version(tool)
        except (OSError, ValueError, WorkspaceError) as exc:
            return None, Finding("remote-error", str(exc))
        if not release:
            return None, Finding(
                "upstream-unknown", f"no compatible release reported for {tool.package}"
            )
        return release, None

    lookup_upstream = latest if remote else None
    items = []
    now = time.time()
    for tool in selected:
        active = active_path(tool)
        copies = [
            r
            for r in records.get(tool.name, ())
            if explicit is None or (r.root and Path(r.root) == explicit)
        ]
        for record in copies:
            if isinstance(record, InvalidReceipt):
                items.append(
                    ToolCheckItem(
                        name=tool.name,
                        findings=(Finding("invalid-receipt", record.reason),),
                    )
                )
                continue
            target = Target(
                record.method,
                Path(record.root) if record.root else None,
                Path(record.path),
            )
            items.append(
                _inspect_tool(
                    tool,
                    record,
                    target,
                    active,
                    installers.get(record.method),
                    lookup_upstream,
                    stale_days,
                    now,
                )
            )
        if not _needs_unrecorded_check(copies, active, explicit):
            continue
        try:
            target, owned = _unrecorded_target(
                tool, explicit, active, installers, remote
            )
            if _outside_native_install_dir(tool, target, active, installers):
                items.append(
                    ToolCheckItem(
                        name=tool.name,
                        healthy_status="outside-install-dir",
                        path=active,
                        hint=f"No native installation found under {explicit}; omit --install-dir to check system availability.",
                    )
                )
                continue
            item = _inspect_tool(
                tool,
                None,
                target,
                active,
                installers.get(target.method),
                lookup_upstream,
                stale_days,
                now,
                owned=owned,
            )
        except (OSError, ValueError, WorkspaceError) as exc:
            item = ToolCheckItem(
                name=tool.name, findings=(Finding("unavailable", str(exc)),)
            )
        items.append(item)
    return ToolCheckReport(tuple(items))


def choose_receipt(
    name: str, explicit: Path | None, active: Path | None = None
) -> Receipt | None:
    with receipts(write=False) as db:
        records = list_receipts(db, name)
    if explicit is not None:
        records = [r for r in records if r.root and Path(r.root) == explicit]
    for record in records:
        if isinstance(record, InvalidReceipt):
            fail(f"invalid installation receipt for {name}: {record.reason}")
    if explicit is not None:
        return next(iter(records), None)
    for record in records:
        if same_entry(Path(record.path), active):
            return record
    if len(records) > 1:
        fail("multiple recorded tool locations; select one with --install-dir")
    return next(iter(records), None)


def forget_installation(
    name: str, install_dir: str | None, dry_run: bool, progress: Progress | None
) -> None:
    try:
        explicit = (
            expand_path(install_dir, Path.cwd()).resolve() if install_dir else None
        )
        with nullcontext() if dry_run else tool_lock(name):
            receipt = choose_receipt(name, explicit)
            if not receipt:
                fail(
                    f"no recorded installation for {name} at {explicit or 'the selected location'}"
                )
            if not dry_run:
                release_installation(receipt, forget=True)
            emit_event(
                progress,
                f"{'Would forget' if dry_run else 'Forgot'} {name} at {receipt.path}",
            )
    except (OSError, sqlite3.Error) as exc:
        raise WorkspaceError(f"{name}: {exc}") from exc


def portable_target(
    tool: Tool, root: Path | None, dry_run: bool, reason: str
) -> Target:
    portable = _active_installers().get("portable")
    supports = (
        portable.supports_tool(tool)
        if portable is not None and portable.supports_tool is not None
        else False
    )
    if not supports:
        fail(reason)
    if root is None:
        root = windows_root(dry_run) if os.name == "nt" else Path.home() / ".local"
    return Target("portable", root, None)


def recorded_target(tool: Tool, receipt: Receipt, action: str) -> Target:
    backend = _active_installers().get(receipt.method)
    if backend is None:
        fail(
            f"unknown recorded installer {receipt.method!r}; use hgc tool uninstall {tool.name} --forget"
        )
    if receipt.package.partition("[")[0] != tool.package.partition("[")[0]:
        fail(
            f"recorded package {receipt.package} differs from configured package {tool.package}; "
            f"use hgc tool uninstall {tool.name} --forget to discard the old receipt"
        )
    root = Path(receipt.root) if receipt.root else None
    if backend.kind is ToolInstallerKind.PORTABLE:
        entry = Path(receipt.path)
        if backend.verify_recorded is not None:
            backend.verify_recorded(tool, root, entry, receipt.checksum, action)
    else:
        entry = _owned_by_backend(backend, tool, root)
        if not entry and Path(receipt.path).exists():
            fail(
                f"{tool.name}: no installation owned by {receipt.method} at {receipt.path}; "
                f"use hgc tool uninstall {tool.name} --forget to discard the receipt"
            )
        if (
            entry
            and not same_entry(entry, Path(receipt.path))
            and (not root or not entry.resolve().is_relative_to(root))
        ):
            fail(f"{tool.name}: recorded executable changed to {entry}")
    return Target(receipt.method, root, entry)


def resolve_target(
    tool: Tool,
    action: str,
    explicit: Path | None,
    active: Path | None,
    receipt: Receipt | None,
    dry_run: bool,
) -> Target:
    if receipt:
        return recorded_target(tool, receipt, action)

    installers = _active_installers()
    backends = installers.available_backends(tool.methods)

    @cache
    def discover(backend: ToolInstallerBackend, root: Path | None) -> Path | None:
        return _owned_by_backend(backend, tool, root)

    if active and not explicit:
        for backend in backends:
            entry = discover(backend, None)
            if same_entry(entry, active):
                return Target(backend.name, None, entry)
    root = explicit
    if root is None and action == "install" and os.name == "nt":
        root = windows_root(dry_run)
    if not backends:
        return portable_target(
            tool,
            root,
            dry_run,
            f"{tool.name}: no available installer among {', '.join(tool.methods)}",
        )
    backend = backends[0]
    method = backend.name
    if backend.kind is ToolInstallerKind.LANGUAGE:
        entry = discover(backend, root) if root else None
    else:
        native = discover(backend, None)
        entry = (
            native
            if native and (not root or native.absolute().is_relative_to(root))
            else None
        )
        if root and not entry and (not backend.supports_custom_root or native):
            return portable_target(
                tool, root, dry_run, f"{method} cannot install {tool.package} in {root}"
            )
        if (
            not root
            and not same_entry(entry, active)
            and action in {"uninstall", "upgrade"}
        ):
            entry = None
    return Target(method, root, entry)


def record_install(
    tool: Tool, target: Target, installed: Path, checksum: str | None
) -> None:
    record = Receipt(
        tool.name,
        str(target.root or ""),
        target.method,
        tool.package,
        str(installed),
        checksum,
    )
    with directory_lock(installed.parent), receipts(write=True) as db:
        remember(db, record)
        if os.name == "nt" and target.root:
            try:
                publish(db, installed.parent)
            except (OSError, WorkspaceError):
                # A verified installation can retry PATH publication on its next install.
                db.commit()
                raise


def report_active(
    tool: Tool,
    progress: Progress | None,
    verified: Status | None = None,
    *,
    reused: bool = False,
) -> None:
    path = active_path(tool)
    matches = verified is not None and same_entry(verified.path, path)
    if verified is not None:
        if matches and reused:
            emit_event(progress, verified.display(tool.name))
            return
        emit_event(progress, "Installed: " + verified.display(tool.name))
    if matches:
        status = Status(path, verified.version, verified.status)
    else:
        status = probe(tool, path) if path else Status(None, None, "missing")
    emit_event(progress, "PATH: " + status.display(tool.name))
    if verified and verified.path and not matches:
        emit_event(
            progress,
            f"To select this installation, prepend {verified.path.parent} to the current shell's PATH.",
        )


def execute_change(
    tool: Tool,
    target: Target,
    action: str,
    args: tuple[str, ...],
    version: str | None,
    status: Status,
    receipt: Receipt | None,
    progress: Progress | None,
) -> tuple[Path | None, str | None]:
    backend = _active_installers().get(target.method)
    if backend is None:
        fail(f"unknown tool installer: {target.method}")
    return backend.apply_change(
        ToolChangeRequest(
            tool=tool,
            root=target.root,
            entry=target.entry,
            action=action,
            args=args,
            resolved_version=version,
            detected_version=status.version,
            checksum=receipt.checksum if receipt else None,
            progress=progress,
        )
    )


def manage_tool(
    tool: Tool,
    action: str,
    *,
    install_dir: str | None = None,
    extra: tuple[str, ...] = (),
    dry_run: bool = False,
    post_install: bool = False,
    retry_options: Sequence[str] | None = None,
    extra_path_dirs: Sequence[Path] = (),
    progress: Progress | None = None,
) -> Path | None:
    try:
        if post_install and not tool.post_install_args:
            fail(f"{tool.name}: no post_install_args configured")
        scoped_retry = (
            (
                *retry_options,
                *(("--install-dir", install_dir) if install_dir else ()),
            )
            if retry_options is not None
            else None
        )
        package = tool.package.partition("[")[0]
        lock = (
            tool_lock(tool.name, tool.command, canonicalize_name(package))
            if not dry_run
            else nullcontext()
        )
        resolved_entry: Path | None = None
        post_run: PostInstallRun | None = None
        try:
            with lock:
                explicit = (
                    expand_path(install_dir, Path.cwd()).resolve()
                    if install_dir
                    else None
                )
                active = active_path(tool)
                receipt = choose_receipt(tool.name, explicit, active)
                current: Status | None = None
                if (
                    action == "install"
                    and active
                    and not (receipt or explicit or extra or tool.extras)
                ):
                    current = probe(tool, active)
                if current is not None and current.status == "available":
                    resolved_entry, post_run = _finish_reused(
                        tool,
                        active,
                        current,
                        dry_run,
                        post_install,
                        progress,
                        retry_options=scoped_retry,
                        extra_path_dirs=extra_path_dirs,
                    )
                else:
                    target = resolve_target(
                        tool, action, explicit, active, receipt, dry_run
                    )
                    resolved_entry, post_run = _apply(
                        tool,
                        target,
                        receipt,
                        action,
                        extra,
                        current,
                        dry_run,
                        post_install,
                        progress,
                        retry_options=scoped_retry,
                        extra_path_dirs=extra_path_dirs,
                    )
            if post_run is not None:
                post_run.wait()
            return resolved_entry
        finally:
            if post_run is not None:
                post_run.close()
    except (OSError, ValueError, sqlite3.Error, zipfile.BadZipFile) as exc:
        raise WorkspaceError(f"{tool.name}: {exc}") from exc


def install_catalog_tools(
    tools: dict[str, Tool],
    *,
    install_dir: str | None = None,
    dry_run: bool = False,
    progress: Progress | None = None,
) -> list[str]:
    failures: list[str] = []
    failed: set[str] = set()
    resolved_dirs: dict[str, Path] = {}
    for tool in resolve_tool_order(tools):
        if failed_deps := [dep for dep in tool.depends_on if dep in failed]:
            failed.add(tool.name)
            failures.append(
                f"{tool.name}: skipped because dependency {', '.join(failed_deps)} failed"
            )
            continue
        dep_dirs = [
            resolved_dirs[dep] for dep in tool.depends_on if dep in resolved_dirs
        ]
        extra_kwargs = (
            {"extra_path_dirs": tuple(dep_dirs)} if dep_dirs else {}
        )
        try:
            installed = manage_tool(
                tool,
                "install",
                install_dir=install_dir,
                dry_run=dry_run,
                progress=progress,
                **extra_kwargs,
            )
        except WorkspaceError as exc:
            failed.add(tool.name)
            failures.append(f"{tool.name}: {exc}")
        else:
            if isinstance(installed, Path):
                resolved_dirs[tool.name] = installed.parent
    return failures


def _finish_reused(
    tool: Tool,
    entry: Path,
    status: Status,
    dry_run: bool,
    post_install: bool,
    progress: Progress | None,
    *,
    retry_options: Sequence[str] | None = None,
    extra_path_dirs: Sequence[Path] = (),
) -> tuple[Path, PostInstallRun | None]:
    report_active(tool, progress, status, reused=True)
    if not post_install:
        return entry, None
    if dry_run:
        _preview_post_install(entry, tool, progress)
        return entry, None
    return entry, _start_post_install(
        tool,
        entry,
        progress,
        reused=True,
        retry_options=retry_options,
        extra_path_dirs=extra_path_dirs,
    )


def _apply(
    tool: Tool,
    target: Target,
    receipt: Receipt | None,
    action: str,
    extra: tuple[str, ...],
    current: Status | None,
    dry_run: bool,
    post_install: bool,
    progress: Progress | None,
    *,
    retry_options: Sequence[str] | None = None,
    extra_path_dirs: Sequence[Path] = (),
) -> tuple[Path | None, PostInstallRun | None]:
    entry = target.entry
    if action in {"uninstall", "upgrade"} and (not entry or not entry.is_file()):
        if action == "uninstall" and receipt and not Path(receipt.path).exists():
            if not dry_run:
                release_installation(receipt)
            emit_event(progress, f"{tool.name}: already removed from {receipt.path}")
            report_active(tool, progress)
            return None, None
        hint = (
            f"; use hgc tool uninstall {tool.name} --forget to discard the receipt"
            if receipt
            else ""
        )
        fail(
            f"{tool.name}: no installation owned by {target.method} at {target.location}{hint}"
        )

    args = (*tool.install_args, *extra) if action != "uninstall" else ()
    status = Status(None, None, "missing")
    if (
        entry
        and action != "uninstall"
        and not (action == "upgrade" and target.method == "portable")
    ):
        status = (
            current
            if current and same_entry(current.path, entry)
            else probe(tool, entry)
        )
    backend = _active_installers().get(target.method)
    if (
        action == "install"
        and status.status == "available"
        and not extra
        and (
            not tool.extras
            or (
                backend is not None
                and backend.has_extras is not None
                and backend.has_extras(tool, target.root)
            )
        )
    ):
        assert entry is not None
        if not dry_run and os.name == "nt" and target.root:
            record_install(tool, target, entry, receipt.checksum if receipt else None)
        return _finish_reused(
            tool,
            entry,
            status,
            dry_run,
            post_install,
            progress,
            retry_options=retry_options,
            extra_path_dirs=extra_path_dirs,
        )

    version = None
    if (
        not dry_run
        and action != "uninstall"
        and backend is not None
        and backend.kind is ToolInstallerKind.NATIVE
    ):
        version = (
            backend.compatible_version(tool)
            if backend.compatible_version is not None
            else None
        )
        if version is None:
            reason = f"{target.method}: no compatible {tool.package} version for {tool.version or '*'}"
            if receipt or action == "upgrade":
                fail(reason)
            target = portable_target(tool, target.root, dry_run, reason)
        elif (
            backend.reuses_matching_version
            and not extra
            and status.version == upstream_version(version)
            and entry is not None
        ):
            return _finish_reused(
                tool,
                entry,
                status,
                dry_run,
                post_install,
                progress,
                retry_options=retry_options,
                extra_path_dirs=extra_path_dirs,
            )
    emit_event(
        progress,
        f"{'Would ' if dry_run else ''}{action} {tool.package} {tool.version or '*'} via {target.method} at {target.location}"
        + (" " + shlex.join(args) if args else ""),
    )
    if dry_run:
        if post_install:
            _preview_post_install(target.entry or tool.command, tool, progress)
        return target.entry, None

    installed, checksum = execute_change(
        tool, target, action, args, version, status, receipt, progress
    )
    return finish_change(
        tool,
        target,
        action,
        installed,
        checksum,
        receipt,
        post_install,
        progress,
        retry_options=retry_options,
        extra_path_dirs=extra_path_dirs,
    )


def _retry_post_install_command(
    tool: Tool, retry_options: Sequence[str] = ()
) -> str:
    return shlex.join(
        ("hgc", "tool", "install", tool.name, *retry_options, "--post-install")
    )


def _fail_post_install(
    tool: Tool,
    installed: Path,
    *,
    reused: bool,
    retry_options: Sequence[str] | None,
    detail: str,
) -> NoReturn:
    direct = shlex.join((str(installed), *tool.post_install_args))
    retry = (
        f"{_retry_post_install_command(tool, retry_options)} (or {direct})"
        if retry_options is not None
        else direct
    )
    status = "reused" if reused else "installed and recorded"
    fail(
        f"{tool.name} was {status}, but post-install failed ({detail}). "
        f"Retry with: {retry}"
    )


def _preview_post_install(
    executable: str | Path, tool: Tool, progress: Progress | None
) -> None:
    emit_event(
        progress,
        "Would run post-install: " + shlex.join((str(executable), *tool.post_install_args)),
    )


def _resolve_post_install_command(argv: list[str], env: dict[str, str]) -> list[str]:
    command = argv
    if os.name == "nt":
        exe = shutil.which(argv[0], path=env.get("PATH"))
        if exe and Path(exe).suffix.lower() in {".cmd", ".bat"}:
            shim = Path(exe)
            command = [str(shim), *argv[1:]]
            script = node_script(shim)
            if script:
                node = shim.with_name("node.exe")
                command = [
                    str(node) if node.is_file() else "node",
                    str(script),
                    *argv[1:],
                ]
            elif any(re.search(r'[&|<>^%!()\r\n"]', arg) for arg in argv[1:]):
                fail(f"cannot pass shell metacharacters through batch wrapper {shim}")
    return command


def _spawn_post_install(
    command: list[str],
    *,
    env: dict[str, str],
    interactive_tty: bool,
    progress: Progress | None,
) -> subprocess.Popen:
    if interactive_tty:
        return subprocess.Popen(command, env=env)
    if progress is not None:
        return subprocess.Popen(
            command,
            env=env,
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            encoding="utf-8",
            errors="replace",
        )
    return subprocess.Popen(
        command,
        env=env,
        stdin=subprocess.DEVNULL,
        stdout=subprocess.PIPE,
        stderr=subprocess.PIPE,
        encoding="utf-8",
        errors="replace",
    )


def _verified_executable(installed: Path) -> Path:
    if installed.is_symlink():
        resolved = installed.resolve()
        if resolved.is_file() and (
            resolved.name == installed.name
            or resolved.suffix.lower() in {".js", ".mjs", ".cjs"}
        ):
            return resolved
    return installed


def _start_post_install(
    tool: Tool,
    installed: Path,
    progress: Progress | None,
    *,
    reused: bool,
    retry_options: Sequence[str] | None = None,
    extra_path_dirs: Sequence[Path] = (),
) -> PostInstallRun:
    executable = _verified_executable(installed)
    argv = [str(executable), *tool.post_install_args]
    emit_event(progress, "Running post-install: " + shlex.join(argv))
    bin_dirs = list(
        dict.fromkeys(
            (
                str(executable.parent),
                str(installed.parent),
                *(str(d) for d in extra_path_dirs),
            )
        )
    )
    current_path = os.environ.get("PATH", "")
    path_parts = (*bin_dirs, current_path) if current_path else tuple(bin_dirs)
    env = {**os.environ, "PATH": os.pathsep.join(path_parts)}
    interactive_tty = bool(sys.stdin is not None and sys.stdin.isatty())
    try:
        command = _resolve_post_install_command(argv, env)
        child = _spawn_post_install(
            command,
            env=env,
            interactive_tty=interactive_tty,
            progress=progress,
        )
    except OSError as exc:
        _fail_post_install(
            tool,
            installed,
            reused=reused,
            retry_options=retry_options,
            detail=f"cannot run {argv[0]}: {exc}",
        )
    except WorkspaceError as exc:
        _fail_post_install(
            tool,
            installed,
            reused=reused,
            retry_options=retry_options,
            detail=str(exc),
        )
    return PostInstallRun(
        tool=tool,
        installed=installed,
        argv=tuple(argv),
        child=child,
        interactive_tty=interactive_tty,
        progress=progress,
        reused=reused,
        retry_options=retry_options,
    )


def finish_change(
    tool: Tool,
    target: Target,
    action: str,
    installed: Path | None,
    checksum: str | None,
    receipt: Receipt | None,
    post_install: bool,
    progress: Progress | None,
    *,
    retry_options: Sequence[str] | None = None,
    extra_path_dirs: Sequence[Path] = (),
) -> tuple[Path | None, PostInstallRun | None]:
    if action == "uninstall":
        if installed:
            fail(
                f"{target.method} still reports an installed executable at {installed}"
            )
        if receipt:
            release_installation(receipt)
        report_active(tool, progress)
        return None, None
    if not installed:
        fail(
            f"{target.method} did not expose {tool.command} at the selected location: {target.location}"
        )
    verified = probe(tool, installed)
    if verified.status != "available":
        fail(f"installed tool failed verification: {verified.display(tool.name)}")
    record_install(tool, target, installed, checksum)
    report_active(tool, progress, verified)
    if post_install:
        return installed, _start_post_install(
            tool,
            installed,
            progress,
            reused=False,
            retry_options=retry_options,
            extra_path_dirs=extra_path_dirs,
        )
    if tool.post_install_args:
        direct = shlex.join((str(installed), *tool.post_install_args))
        note = (
            f"Note: post-install step not run by default; run `{_retry_post_install_command(tool, retry_options)}` to execute: {direct}"
            if retry_options is not None
            else f"Note: post-install step not run by default; run: {direct}"
        )
        emit_event(progress, note)
    return installed, None

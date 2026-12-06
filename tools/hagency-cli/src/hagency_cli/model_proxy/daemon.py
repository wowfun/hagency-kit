from __future__ import annotations

import contextlib
import ctypes
import hashlib
import importlib.util
import json
import math
import os
import secrets
import shutil
import signal
import subprocess
import sys
import time
from collections.abc import Iterator, Mapping
from dataclasses import dataclass
from pathlib import Path
from typing import Any, cast

from hagency_cli.kernel.capabilities import (
    SERVICE_MODEL_PROXY_RUNTIME,
    CapabilityUnavailableError,
    ModelProxyRuntimeSlot,
    missing_extra_hint,
)
from hagency_cli.kernel.services import active_services
from hagency_cli.paths import user_state_dir

from .config import load_proxy_configs, validate_loopback_host

DEFAULT_WORKER_MODULE = "hagency_cli.model_proxy.worker"
MODEL_PROXY_EXTRA_HINT = missing_extra_hint("model proxy", "model-proxy")


def model_proxy_dependencies_available() -> bool:
    try:
        return importlib.util.find_spec("aiohttp") is not None
    except ModuleNotFoundError:
        return False


def _resolve_worker_module() -> str:
    slot = active_services().get(SERVICE_MODEL_PROXY_RUNTIME)
    if not isinstance(slot, ModelProxyRuntimeSlot):
        raise ModelProxyServiceError(MODEL_PROXY_EXTRA_HINT)
    try:
        return slot.require_worker_module()
    except CapabilityUnavailableError as exc:
        raise ModelProxyServiceError(str(exc)) from exc


START_TIMEOUT_SECONDS = 10.0
STOP_TIMEOUT_SECONDS = 10.0
LOG_ROTATION_BYTES = 10 * 1024 * 1024
LOG_ROTATION_BACKUPS = 3
STARTUP_NONCE_ENV = "HAGENCY_MODEL_PROXY_STARTUP_NONCE"
WINDOWS_CREATE_NEW_PROCESS_GROUP = 0x00000200
WINDOWS_DETACHED_PROCESS = 0x00000008
WINDOWS_CREATE_NO_WINDOW = 0x08000000
_LOCAL_PROCESSES: dict[int, subprocess.Popen[bytes]] = {}
WINDOWS_PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
WINDOWS_STILL_ACTIVE = 259
WINDOWS_ERROR_ACCESS_DENIED = 5


class ModelProxyServiceError(RuntimeError):
    pass


@dataclass(frozen=True)
class ServicePaths:
    directory: Path
    state: Path
    lock: Path
    log: Path

    @property
    def debug_directory(self) -> Path:
        return self.directory / "debug"


@dataclass(frozen=True)
class ServiceState:
    pid: int
    config: tuple[Path, ...]
    host: str
    port: int
    started_at: float
    process_identity: str
    startup_nonce: str
    debug: bool = False


def service_paths(
    config_files: tuple[Path, ...],
    *,
    environ: Mapping[str, str] | None = None,
) -> ServicePaths:
    root = user_state_dir(environ=environ)
    identity = hashlib.sha256(
        b"\0".join(os.fsencode(os.path.normcase(p)) for p in config_files)
    ).hexdigest()[:16]
    directory = root / "model-proxy" / identity
    return ServicePaths(
        directory=directory,
        state=directory / "state.json",
        lock=directory / "control.lock",
        log=directory / "service.log",
    )


def _windows_pid_alive(pid: int) -> bool:
    try:
        ctypes_windows = cast(Any, ctypes)
        kernel32 = ctypes_windows.WinDLL("kernel32", use_last_error=True)
        open_process = kernel32.OpenProcess
        open_process.argtypes = [ctypes.c_ulong, ctypes.c_int, ctypes.c_ulong]
        open_process.restype = ctypes.c_void_p
        get_exit_code = kernel32.GetExitCodeProcess
        get_exit_code.argtypes = [ctypes.c_void_p, ctypes.POINTER(ctypes.c_ulong)]
        get_exit_code.restype = ctypes.c_int
        close_handle = kernel32.CloseHandle
        close_handle.argtypes = [ctypes.c_void_p]
        close_handle.restype = ctypes.c_int
        handle = open_process(WINDOWS_PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)
        if not handle:
            return ctypes_windows.get_last_error() == WINDOWS_ERROR_ACCESS_DENIED
        try:
            exit_code = ctypes.c_ulong()
            if not get_exit_code(handle, ctypes.byref(exit_code)):
                return False
            return exit_code.value == WINDOWS_STILL_ACTIVE
        finally:
            close_handle(handle)
    except (AttributeError, OSError, TypeError):
        return False


class _WindowsFileTime(ctypes.Structure):
    _fields_ = (("low", ctypes.c_ulong), ("high", ctypes.c_ulong))


def _windows_process_identity(pid: int) -> str | None:
    try:
        ctypes_windows = cast(Any, ctypes)
        kernel32 = ctypes_windows.WinDLL("kernel32", use_last_error=True)
        open_process = kernel32.OpenProcess
        open_process.argtypes = [ctypes.c_ulong, ctypes.c_int, ctypes.c_ulong]
        open_process.restype = ctypes.c_void_p
        get_process_times = kernel32.GetProcessTimes
        get_process_times.argtypes = [
            ctypes.c_void_p,
            ctypes.POINTER(_WindowsFileTime),
            ctypes.POINTER(_WindowsFileTime),
            ctypes.POINTER(_WindowsFileTime),
            ctypes.POINTER(_WindowsFileTime),
        ]
        get_process_times.restype = ctypes.c_int
        close_handle = kernel32.CloseHandle
        close_handle.argtypes = [ctypes.c_void_p]
        close_handle.restype = ctypes.c_int
        handle = open_process(WINDOWS_PROCESS_QUERY_LIMITED_INFORMATION, 0, pid)
        if not handle:
            return None
        try:
            creation = _WindowsFileTime()
            exit_time = _WindowsFileTime()
            kernel_time = _WindowsFileTime()
            user_time = _WindowsFileTime()
            if not get_process_times(
                handle,
                ctypes.byref(creation),
                ctypes.byref(exit_time),
                ctypes.byref(kernel_time),
                ctypes.byref(user_time),
            ):
                return None
            return f"windows:{creation.high << 32 | creation.low}"
        finally:
            close_handle(handle)
    except (AttributeError, OSError, TypeError):
        return None


def process_identity(pid: int, *, platform: str | None = None) -> str | None:
    platform = os.name if platform is None else platform
    if platform == "nt":
        return _windows_process_identity(pid)
    try:
        stat = (Path("/proc") / str(pid) / "stat").read_text(encoding="ascii")
    except (OSError, UnicodeDecodeError):
        return None
    closing = stat.rfind(")")
    fields = stat[closing + 2 :].split() if closing >= 0 else []
    if len(fields) <= 19:
        return None
    return f"linux:{fields[19]}"


def _pid_alive(pid: int, *, platform: str | None = None) -> bool:
    if pid <= 0:
        return False
    local_process = _LOCAL_PROCESSES.get(pid)
    if local_process is not None:
        if local_process.poll() is None:
            return True
        _LOCAL_PROCESSES.pop(pid, None)
        return False
    platform = os.name if platform is None else platform
    if platform == "nt":
        return _windows_pid_alive(pid)
    if platform != "nt":
        try:
            waited, _status = os.waitpid(pid, os.WNOHANG)
        except ChildProcessError:
            pass
        else:
            if waited == pid:
                return False
    try:
        os.kill(pid, 0)
    except ProcessLookupError:
        return False
    except PermissionError:
        return True
    return True


def _read_state(path: Path) -> ServiceState | None:
    try:
        raw: Any = json.loads(path.read_text(encoding="utf-8"))
    except FileNotFoundError:
        return None
    except (OSError, UnicodeDecodeError, json.JSONDecodeError) as exc:
        raise ModelProxyServiceError(f"invalid model proxy state file: {path}") from exc
    if (
        not isinstance(raw, dict)
        or not isinstance(raw.get("pid"), int)
        or isinstance(raw.get("pid"), bool)
        or raw["pid"] <= 0
        or not isinstance(raw.get("config"), list)
        or not raw["config"]
        or not all(isinstance(p, str) for p in raw["config"])
        or not isinstance(raw.get("host"), str)
        or not isinstance(raw.get("port"), int)
        or isinstance(raw.get("port"), bool)
        or not 1 <= raw["port"] <= 65535
        or not isinstance(raw.get("started_at"), int | float)
        or isinstance(raw.get("started_at"), bool)
        or not math.isfinite(raw["started_at"])
        or raw["started_at"] < 0
        or not isinstance(raw.get("process_identity"), str)
        or not raw["process_identity"]
        or not isinstance(raw.get("startup_nonce"), str)
        or not raw["startup_nonce"]
        or not isinstance(raw.get("debug", False), bool)
    ):
        raise ModelProxyServiceError(f"invalid model proxy state file: {path}")
    return ServiceState(
        pid=raw["pid"],
        config=tuple(map(Path, raw["config"])),
        host=raw["host"],
        port=raw["port"],
        started_at=float(raw["started_at"]),
        process_identity=raw["process_identity"],
        startup_nonce=raw["startup_nonce"],
        debug=raw.get("debug", False),
    )


def write_service_state(path: Path, state: ServiceState) -> None:
    path.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    temporary = path.with_name(f".{path.name}.{state.pid}.tmp")
    temporary.write_text(
        json.dumps(
            {
                "pid": state.pid,
                "config": [str(p) for p in state.config],
                "host": state.host,
                "port": state.port,
                "started_at": state.started_at,
                "process_identity": state.process_identity,
                "startup_nonce": state.startup_nonce,
                "debug": state.debug,
            },
            separators=(",", ":"),
        ),
        encoding="utf-8",
    )
    temporary.replace(path)


def remove_service_state(path: Path, *, pid: int) -> None:
    try:
        state = _read_state(path)
    except ModelProxyServiceError:
        return
    if state is not None and state.pid == pid:
        path.unlink(missing_ok=True)


def _lock_descriptor(descriptor: int, *, platform: str) -> None:
    if platform == "nt":
        msvcrt = cast(Any, __import__("msvcrt"))

        os.lseek(descriptor, 0, os.SEEK_SET)
        msvcrt.locking(descriptor, msvcrt.LK_NBLCK, 1)
        return
    import fcntl

    fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)


def _unlock_descriptor(descriptor: int, *, platform: str) -> None:
    if platform == "nt":
        msvcrt = cast(Any, __import__("msvcrt"))

        os.lseek(descriptor, 0, os.SEEK_SET)
        msvcrt.locking(descriptor, msvcrt.LK_UNLCK, 1)
        return
    import fcntl

    fcntl.flock(descriptor, fcntl.LOCK_UN)


@contextlib.contextmanager
def _control_lock(paths: ServicePaths) -> Iterator[None]:
    paths.directory.mkdir(parents=True, exist_ok=True, mode=0o700)
    try:
        paths.directory.chmod(0o700)
    except OSError:
        pass
    descriptor = os.open(paths.lock, os.O_CREAT | os.O_RDWR, 0o600)
    locked = False
    try:
        try:
            _lock_descriptor(descriptor, platform=os.name)
        except OSError as exc:
            raise ModelProxyServiceError(
                "another model proxy lifecycle command is already running"
            ) from exc
        locked = True
        yield
    finally:
        if locked:
            with contextlib.suppress(OSError):
                _unlock_descriptor(descriptor, platform=os.name)
        os.close(descriptor)


def _worker_command(
    config_files: tuple[Path, ...],
    host: str,
    port: int,
    *,
    debug: bool = False,
    worker_module: str = DEFAULT_WORKER_MODULE,
) -> list[str]:
    if getattr(sys, "frozen", False):
        python_exe = shutil.which("python") or shutil.which("python3")
        if not python_exe:
            raise ModelProxyServiceError(
                "Cannot find Python interpreter. Please ensure Python is installed and in PATH."
            )
    else:
        python_exe = sys.executable

    # On Windows, prefer pythonw.exe (windowless Python) to avoid creating
    # a visible console window when spawning the worker.
    if os.name == "nt":
        pythonw = os.path.join(os.path.dirname(python_exe), "pythonw.exe")
        if os.path.isfile(pythonw):
            python_exe = pythonw

    return [
        python_exe,
        "-m",
        worker_module,
        *(word for path in config_files for word in ("--config", str(path))),
        "--host",
        host,
        "--port",
        str(port),
    ] + (["--debug"] if debug else [])


def _worker_environment(startup_nonce: str) -> dict[str, str]:
    environ = dict(os.environ)
    source_root = str(Path(__file__).resolve().parents[2])
    current = environ.get("PYTHONPATH")
    environ["PYTHONPATH"] = (
        source_root if not current else os.pathsep.join((source_root, current))
    )
    environ[STARTUP_NONCE_ENV] = startup_nonce
    return environ


def _spawn_worker(
    command: list[str],
    log_handle: Any,
    *,
    environ: Mapping[str, str],
    platform: str | None = None,
) -> subprocess.Popen[bytes]:
    platform = os.name if platform is None else platform
    options: dict[str, Any] = {
        "stdin": subprocess.DEVNULL,
        "stdout": log_handle,
        "stderr": subprocess.STDOUT,
        "close_fds": True,
        "env": dict(environ),
    }
    if platform == "nt":
        # STARTUPINFO with SW_HIDE ensures no visible window even when
        # Python launchers (e.g. uv-managed venvs) spawn child processes.
        startupinfo = subprocess.STARTUPINFO()
        startupinfo.dwFlags |= subprocess.STARTF_USESHOWWINDOW
        startupinfo.wShowWindow = subprocess.SW_HIDE
        options["startupinfo"] = startupinfo
        options["creationflags"] = (
            WINDOWS_CREATE_NEW_PROCESS_GROUP
            | WINDOWS_DETACHED_PROCESS
            | WINDOWS_CREATE_NO_WINDOW
        )
    else:
        options["start_new_session"] = True
    return cast(subprocess.Popen[bytes], subprocess.Popen(command, **options))


def _validate_start_config(config_files: tuple[Path, ...]) -> None:
    # Hook modules execute only in the worker process, where their runtime is used.
    load_proxy_configs(config_files)


def _rotate_service_log(
    path: Path,
    *,
    max_bytes: int = LOG_ROTATION_BYTES,
    backups: int = LOG_ROTATION_BACKUPS,
) -> None:
    try:
        if path.stat().st_size < max_bytes:
            return
        path.with_name(f"{path.name}.{backups}").unlink(missing_ok=True)
        for index in range(backups - 1, 0, -1):
            source = path.with_name(f"{path.name}.{index}")
            if source.exists():
                source.replace(path.with_name(f"{path.name}.{index + 1}"))
        path.replace(path.with_name(f"{path.name}.1"))
    except FileNotFoundError:
        return
    except OSError as exc:
        raise ModelProxyServiceError(
            f"could not rotate model proxy log: {path}"
        ) from exc


def _open_startup_capture(path: Path) -> int:
    if os.name != "nt":
        return os.open(path, os.O_CREAT | os.O_WRONLY | os.O_TRUNC, 0o600)

    import msvcrt
    from ctypes import wintypes

    kernel32 = ctypes.WinDLL("kernel32", use_last_error=True)
    create_file = kernel32.CreateFileW
    create_file.argtypes = (
        wintypes.LPCWSTR,
        wintypes.DWORD,
        wintypes.DWORD,
        wintypes.LPVOID,
        wintypes.DWORD,
        wintypes.DWORD,
        wintypes.HANDLE,
    )
    create_file.restype = wintypes.HANDLE
    generic_write = 0x40000000
    share_read_write_delete = 0x07
    create_always = 2
    file_attribute_normal = 0x80
    # A Python launcher can inherit the redirected handle until the worker
    # exits. Allow verified startup to remove the pathname in that interval.
    handle = create_file(
        str(path),
        generic_write,
        share_read_write_delete,
        None,
        create_always,
        file_attribute_normal,
        None,
    )
    if handle == ctypes.c_void_p(-1).value:
        raise ctypes.WinError(ctypes.get_last_error())
    try:
        return msvcrt.open_osfhandle(handle, os.O_WRONLY | os.O_BINARY)
    except OSError:
        kernel32.CloseHandle.argtypes = (wintypes.HANDLE,)
        kernel32.CloseHandle(handle)
        raise


def _start_model_proxy_locked(
    config_files: tuple[Path, ...],
    paths: ServicePaths,
    *,
    host: str,
    port: int,
    start_timeout_seconds: float,
    debug: bool = False,
    worker_module: str = DEFAULT_WORKER_MODULE,
) -> tuple[ServiceState, ServicePaths]:
    current = _read_state(paths.state)
    if current is not None and _pid_alive(current.pid):
        identity = process_identity(current.pid)
        if identity is None:
            raise ModelProxyServiceError(
                f"could not verify the live worker; retained {paths.state}"
            )
        if identity == current.process_identity:
            raise ModelProxyServiceError(
                f"model proxy is already running with pid {current.pid}"
            )
    paths.state.unlink(missing_ok=True)
    if worker_module != DEFAULT_WORKER_MODULE:
        _rotate_service_log(paths.log)
    startup_nonce = secrets.token_hex(16)
    output = (
        paths.directory / "startup.log"
        if worker_module == DEFAULT_WORKER_MODULE
        else paths.log
    )
    log_descriptor = (
        _open_startup_capture(output)
        if output != paths.log
        else os.open(output, os.O_CREAT | os.O_WRONLY | os.O_APPEND, 0o600)
    )
    with contextlib.suppress(OSError):
        output.chmod(0o600)
    log_handle = os.fdopen(log_descriptor, "ab", buffering=0)
    try:
        process = _spawn_worker(
            _worker_command(
                config_files,
                host,
                port,
                debug=debug,
                worker_module=worker_module,
            ),
            log_handle,
            environ=_worker_environment(startup_nonce),
        )
        log_handle.close()
        _LOCAL_PROCESSES[process.pid] = process
        deadline = time.monotonic() + start_timeout_seconds
        while time.monotonic() < deadline:
            state = _read_state(paths.state)
            if (
                state is not None
                and state.startup_nonce == startup_nonce
                and state.config == config_files
                and state.host == host
                and state.port == port
                and _pid_alive(state.pid)
                and process_identity(state.pid) == state.process_identity
            ):
                if output != paths.log:
                    with contextlib.suppress(OSError):
                        output.unlink()
                return state, paths
            return_code = process.poll()
            if return_code is not None:
                _LOCAL_PROCESSES.pop(process.pid, None)
                raise ModelProxyServiceError(
                    f"model proxy failed to start (exit {return_code}); see {output} or {paths.log}"
                )
            time.sleep(0.05)
        process.terminate()
        with contextlib.suppress(subprocess.TimeoutExpired):
            process.wait(timeout=2)
        _LOCAL_PROCESSES.pop(process.pid, None)
        raise ModelProxyServiceError(
            f"model proxy did not become ready; see {output} or {paths.log}"
        )
    finally:
        log_handle.close()


def start_model_proxy(
    config_files: tuple[Path, ...],
    *,
    host: str,
    port: int,
    start_timeout_seconds: float = START_TIMEOUT_SECONDS,
    debug: bool = False,
) -> tuple[ServiceState, ServicePaths]:
    validate_loopback_host(host)
    worker_module = _resolve_worker_module()
    _validate_start_config(config_files)
    paths = service_paths(config_files)
    with _control_lock(paths):
        return _start_model_proxy_locked(
            config_files,
            paths,
            host=host,
            port=port,
            start_timeout_seconds=start_timeout_seconds,
            debug=debug,
            worker_module=worker_module,
        )


def _stop_model_proxy_locked(
    config_files: tuple[Path, ...],
    paths: ServicePaths,
    *,
    stop_timeout_seconds: float,
) -> tuple[bool, ServicePaths]:
    state = _read_state(paths.state)
    if state is None:
        return False, paths
    if state.config != config_files:
        raise ModelProxyServiceError("model proxy state belongs to another config")

    def matching_process() -> bool:
        if not _pid_alive(state.pid):
            return False
        identity = process_identity(state.pid)
        if identity is None:
            raise ModelProxyServiceError(
                f"could not verify the live worker; retained {paths.state}"
            )
        return identity == state.process_identity

    if not matching_process():
        paths.state.unlink(missing_ok=True)
        return False, paths
    try:
        os.kill(state.pid, signal.SIGTERM)
    except ProcessLookupError:
        paths.state.unlink(missing_ok=True)
        return False, paths

    deadline = time.monotonic() + stop_timeout_seconds
    while time.monotonic() < deadline and matching_process():
        time.sleep(0.05)
    if matching_process():
        try:
            os.kill(state.pid, signal.SIGTERM if os.name == "nt" else signal.SIGKILL)
        except ProcessLookupError:
            pass
        deadline = time.monotonic() + 2
        while time.monotonic() < deadline and matching_process():
            time.sleep(0.05)
    if matching_process():
        raise ModelProxyServiceError(
            f"model proxy did not stop; retained control state at {paths.state}"
        )
    paths.state.unlink(missing_ok=True)
    return True, paths


def stop_model_proxy(
    config_files: tuple[Path, ...],
    *,
    stop_timeout_seconds: float = STOP_TIMEOUT_SECONDS,
) -> tuple[bool, ServicePaths]:
    paths = service_paths(config_files)
    with _control_lock(paths):
        return _stop_model_proxy_locked(
            config_files, paths, stop_timeout_seconds=stop_timeout_seconds
        )


def restart_model_proxy(
    config_files: tuple[Path, ...], *, host: str, port: int, debug: bool = False
) -> tuple[ServiceState, ServicePaths]:
    validate_loopback_host(host)
    worker_module = _resolve_worker_module()
    _validate_start_config(config_files)
    paths = service_paths(config_files)
    with _control_lock(paths):
        _stop_model_proxy_locked(
            config_files, paths, stop_timeout_seconds=STOP_TIMEOUT_SECONDS
        )
        return _start_model_proxy_locked(
            config_files,
            paths,
            host=host,
            port=port,
            start_timeout_seconds=START_TIMEOUT_SECONDS,
            debug=debug,
            worker_module=worker_module,
        )


__all__ = [
    "ModelProxyServiceError",
    "ServicePaths",
    "ServiceState",
    "remove_service_state",
    "process_identity",
    "restart_model_proxy",
    "service_paths",
    "start_model_proxy",
    "stop_model_proxy",
    "write_service_state",
]

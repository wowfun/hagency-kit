from __future__ import annotations

from collections.abc import Callable, Sequence
from dataclasses import dataclass
from enum import Enum
from pathlib import Path
from typing import Any, Protocol, runtime_checkable

from hagency_cli.kernel.registration import record_undo, remember_key

SERVICE_ERRORS = "errors"
SERVICE_SOURCES = "sources"
SERVICE_SKILLS = "skills"
SERVICE_TOOLS = "tools"
SERVICE_TOOL_INSTALLERS = "tool-installers"
SERVICE_CLEANUP_RULES = "cleanup-rules"
SERVICE_SYNC_TRANSPORTS = "sync-transports"
SERVICE_PROVIDERS = "providers"
SERVICE_MODEL_PROXY_RUNTIME = "model-proxy-runtime"

ALL_EXTRAS_INSTALL_HINT = (
    "install 'hagency-cli[all]' (or from a repo checkout: "
    "uv tool install -e 'tools/hagency-cli[all]')"
)


def missing_extra_hint(feature: str, extra: str) -> str:
    """Format a consistent missing-extra error message recommending [all]."""
    return f"{feature} requires optional extra {extra!r}; {ALL_EXTRAS_INSTALL_HINT}"


class CapabilityUnavailableError(RuntimeError):
    """Raised when a fail-closed capability or optional extra is unavailable."""

    def __init__(self, capability: str, message: str) -> None:
        super().__init__(message)
        self.capability = capability


ReferenceFinder = Callable[[Path, str], Sequence[Path]]
GroupSourceResolver = Callable[[Path, str], Sequence[str]]
ProfileConfigLoader = Callable[[Path, str], dict[str, Any]]
# Callable form allows dynamic lookup of module-level DEFAULTS_PATH when patched in tests.
RulePackSource = Path | Callable[[], Path]


class CleanupRulePackRegistry:
    """Ordered cleanup rule-pack file registry (fail-closed on load/validation)."""

    def __init__(self) -> None:
        self._packs: dict[str, RulePackSource] = {}

    def register(self, pack_id: str, path: RulePackSource) -> None:
        if not pack_id:
            raise ValueError("rule pack id must not be empty")
        if pack_id in self._packs:
            raise ValueError(f"duplicate cleanup rule pack: {pack_id}")
        remember_key(self._packs, pack_id)
        self._packs[pack_id] = path

    def packs(self) -> tuple[tuple[str, Path], ...]:
        return tuple(
            (pack_id, source() if callable(source) else source)
            for pack_id, source in self._packs.items()
        )


class SyncTransportRegistry:
    """Named file-sync transport registry (fail-closed on missing/failing backend)."""

    def __init__(self) -> None:
        self._factories: dict[str, Callable[..., Any]] = {}
        self._hints: dict[str, str] = {}

    def register(self, name: str, factory: Callable[..., Any]) -> None:
        if name in self._factories:
            raise ValueError(f"duplicate sync transport: {name}")
        remember_key(self._factories, name)
        remember_key(self._hints, name)
        self._factories[name] = factory
        self._hints.pop(name, None)

    def register_unavailable(self, name: str, message: str) -> None:
        if name not in self._factories:
            remember_key(self._hints, name)
            self._hints[name] = message

    def resolve(self, name: str) -> Callable[..., Any]:
        if name in self._factories:
            return self._factories[name]
        message = self._hints.get(name, f"sync transport {name!r} is not registered")
        raise CapabilityUnavailableError(name, message)


class ToolInstallerKind(str, Enum):
    """Execution model of a registered ToolInstallerBackend."""

    LANGUAGE = "language"
    NATIVE = "native"
    PORTABLE = "portable"


@dataclass(frozen=True)
class ToolChangeRequest:
    """Parameters passed to a registered ToolInstallerBackend during apply."""

    tool: Any
    root: Path | None
    entry: Path | None
    action: str
    args: tuple[str, ...]
    resolved_version: str | None
    detected_version: Any
    checksum: str | None
    progress: Any


@dataclass(frozen=True)
class ToolInstallerBackend:
    """Single tool installation backend registered into ToolInstallerRegistry."""

    name: str
    kind: ToolInstallerKind
    is_available: Callable[[], bool]
    apply_change: Callable[[ToolChangeRequest], tuple[Path | None, str | None]]
    owned_entry: Callable[[Any, Path | None], Path | None] | None = None
    compatible_version: Callable[[Any], str | None] | None = None
    supports_tool: Callable[[Any], bool] | None = None
    supports_custom_root: bool = False
    reuses_matching_version: bool = False
    has_extras: Callable[[Any, Path | None], bool] | None = None
    verify_recorded: (
        Callable[[Any, Path | None, Path, str | None, str], None] | None
    ) = None


class ToolInstallerRegistry:
    """Installer backend registry with candidate-selection fallback semantics."""

    def __init__(self) -> None:
        self._backends: dict[str, ToolInstallerBackend] = {}

    def register(self, backend: ToolInstallerBackend) -> None:
        if backend.name in self._backends:
            raise ValueError(f"duplicate tool installer: {backend.name}")
        remember_key(self._backends, backend.name)
        self._backends[backend.name] = backend

    def get(self, name: str) -> ToolInstallerBackend | None:
        return self._backends.get(name)

    def declarable_methods(self) -> frozenset[str]:
        return frozenset(
            name
            for name, backend in self._backends.items()
            if backend.kind is not ToolInstallerKind.PORTABLE
        )

    def available_backends(self, methods: Sequence[str]) -> list[ToolInstallerBackend]:
        return [
            backend
            for name in methods
            if (backend := self._backends.get(name)) is not None
            and backend.is_available()
        ]


class ProviderRegistry:
    """Model-proxy provider adapter registry."""

    def __init__(self) -> None:
        self._adapters: dict[str, Any] = {}

    def register(self, name: str, adapter: Any) -> None:
        if name in self._adapters:
            raise ValueError(f"duplicate provider adapter: {name}")
        remember_key(self._adapters, name)
        self._adapters[name] = adapter

    def get(self, name: str) -> Any | None:
        source = self._adapters.get(name)
        if source is None:
            return None
        return source() if callable(source) else source


class ModelProxyRuntimeSlot:
    """Tracks whether the HTTP worker runtime extra (aiohttp/multidict) is active."""

    def __init__(self, unavailable_message: str) -> None:
        self._worker_module: str | None = None
        self._unavailable_message = unavailable_message

    def bind(self, worker_module: str) -> None:
        previous = self._worker_module
        record_undo(lambda: setattr(self, "_worker_module", previous))
        self._worker_module = worker_module

    @property
    def available(self) -> bool:
        return self._worker_module is not None

    def require_worker_module(self) -> str:
        if self._worker_module is None:
            raise CapabilityUnavailableError(
                SERVICE_MODEL_PROXY_RUNTIME, self._unavailable_message
            )
        return self._worker_module


@runtime_checkable
class SourcesService(Protocol):
    def register_reference_finder(self, finder: ReferenceFinder) -> None: ...
    def find_references(self, repo_root: Path, source_name: str) -> list[Path]: ...
    def register_profile_sources_resolver(
        self, resolver: GroupSourceResolver
    ) -> None: ...
    def resolve_profile_sources(
        self, repo_root: Path, profile_name: str
    ) -> list[str]: ...


@runtime_checkable
class SkillsService(Protocol):
    def register_profile_loader(self, loader: ProfileConfigLoader) -> None: ...
    def load_profile(self, repo_root: Path, profile_name: str) -> dict[str, Any]: ...


@runtime_checkable
class ToolsService(Protocol):
    def effective_tools_for_profile(
        self, registry: dict[str, Any], profile: dict[str, Any]
    ) -> dict[str, Any]: ...
    def install_tool(
        self,
        tool: Any,
        *,
        install_dir: str | None,
        dry_run: bool,
        progress: Any = None,
    ) -> None: ...

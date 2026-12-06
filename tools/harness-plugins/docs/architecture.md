# Architecture

[Plugin guide](../README.md) | [Configuration](configuration.md) | [MCP tools](mcp-tools.md) | [Drivers](drivers.md) | [Development](development.md)

`tools/harness-plugins/` provides a shared TypeScript runtime and host-specific plugin bundles so coding harness **B** (such as Antigravity App or CLI) can orchestrate coding harness **A** (ACP-compatible harnesses or OpenAI `codex app-server --stdio`) directly over MCP as a stateful, bidirectional subagent across Linux, macOS, Windows, and WSL — with zero intermediate wrapper-LLM hop.

## Architectural layers

```text
┌────────────────────────────────────────────────────────────────────────────┐
│ Host Harness B (Antigravity App w/ MCP Apps UI · Antigravity CLI text)     │
│ Main Agent direct MCP calls · Inline Subagent Cards · Side-Panel Views     │
└───────────────────┬─────────────────────────────────────────┬──────────────┘
                    │ MCP JSON-RPC 2.0 (stdio)                │ Stop hook JSON (stdin)
┌───────────────────▼───────────────────────┐ ┌───────────────▼──────────────┐
│ @hagency/subagent-host-mcp (mcp-server)   │ │ hook-stop.mjs (fast-path)    │
│ UI capability gate · _meta owner gate ·   │ │ Zero heavy imports ·         │
│ progress heartbeats · self-contained HTML │ │ sessions.interruptByOwner    │
└───────────────────┬───────────────────────┘ └───────────────┬──────────────┘
                    └────────────────────┬────────────────────┘
                                         │ NDJSON over UDS / Versioned Win32 Named Pipe
┌────────────────────────────────────────▼───────────────────────────────────┐
│ Shared Detached Session Daemon (daemon-main.ts + @hagency/subagent-core)   │
│ daemon.hello check · SessionPool · unified finalizeClose · RetainedStore   │
│ 6-layer Choice Resolver · CAS Lockfile Config Writer · CatalogCacheStore   │
└───────────────────┬─────────────────────────────────────────┬──────────────┘
                    │ driverId="acp"                          │ driverId="codex"
┌───────────────────▼───────────────────────┐ ┌───────────────▼──────────────┐
│ @hagency/subagent-driver-acp              │ │ @hagency/subagent-driver-    │
│ @agentclientprotocol/sdk · Live options · │ │ codex                        │
│ Chooser Guard · Scoped agy/dsh/opencode   │ │ codex app-server --stdio ·   │
│ presets · _session/steering               │ │ Win11 MXC sandbox · model/ls │
└───────────────────────────────────────────┘ └──────────────────────────────┘
```

### Enforced package boundaries

| Package | Allowed workspace imports | Role |
| --- | --- | --- |
| `@hagency/subagent-core` | *(none — zero external runtime dependencies)* | `SessionPool`, `RetainedTranscriptStore`, `ConversationDefaultsStore`, `CatalogCacheStore`, 6-layer choice resolver, CAS config writer, versioned IPC daemon server/client (`DAEMON_PROTOCOL_VERSION`), NDJSON framer, symlink/UNC path validator, WSL/Windows interop, and process-group supervisor. |
| `@hagency/subagent-driver-acp` | `@hagency/subagent-core` | ACP client adapter (`@agentclientprotocol/sdk`), tolerant NDJSON stream, preset/profile discovery, live `configOptions` sync, Chooser Guard, and `_session/steering`. |
| `@hagency/subagent-driver-codex` | `@hagency/subagent-core` | Direct JSON-RPC 2.0 wire peer for `codex app-server --stdio`, native + WSL->Windows discovery, `windowsSandbox` readiness/fallback, `model/list` catalog probe, and reverse approval/question handlers. |
| `@hagency/subagent-panel-ui` | *(build-time asset bundler only; zero staged runtime dependencies)* | Preact + `@modelcontextprotocol/ext-apps` single-file HTML builder producing `card.html` (`<= 48 KiB`, card-only CSS) and `panel.html` (`<= 96 KiB`, full panel CSS) into `packages/host-mcp/src/generated/ui-assets.ts`. |
| `@hagency/subagent-host-mcp` | `@hagency/subagent-core`, lazy dynamic `import()` of `driver-acp` and `driver-codex` in `daemon-main.ts` | Zero-SDK stdio MCP server (`mcp-server.ts`), UI resource/tool gating, monotonic `notifications/progress` heartbeats, lightweight CLI waiter (`wait-cli.ts`), detached daemon entrypoint (`daemon-main.ts`), and zero-package-import `Stop` hook (`hook-stop.ts`). |

## Shared Session Daemon, `SessionPool`, and `RetainedTranscriptStore`

A single user-scoped detached daemon owns live child handles in memory and coordinates bounded retained turn records on local storage (see [Configuration](configuration.md) for the authoritative `<stateDir>` and `DAEMON_PROTOCOL_VERSION` path layout):

- **Decoupled IPC endpoint versioning vs. persistent store schema**: `DaemonClient` connects to IPC-versioned sockets/pipes (`daemon-v<v>.sock` on POSIX/WSL or `\\.\pipe\hagency-subagent-<id>-v<v>` on Windows, keyed by `DAEMON_PROTOCOL_VERSION`) so rolling protocol upgrades never collide with older daemons, while retained transcripts (`transcripts-s<s>/`), conversation overrides (`conversation-defaults-s<s>.json`), and model catalogs (`catalog-cache-s<s>.json`) live in a persistent user-state root (`$XDG_STATE_HOME/hagency/subagent-state` on POSIX/WSL; `%LOCALAPPDATA%\hagency\subagent-state` on Windows) keyed by `DAEMON_STORE_SCHEMA_VERSION` so daemon protocol bumps and `tmpfs` resets never wipe recent sessions. `startDaemonServer` sweeps retired `daemon-v<old>.*` / `pids-v<old>` runtime artifacts only when `daemon-v<old>.lock` is not held by a live PID, and removes retired store schemas (`s<old>` / legacy pre-decoupling `transcripts-v*` stores).
- **Unified `finalizeClose`, capacity reclaim, & separated transcript retention**:
  - Explicit `cancel(scope="session")`, background idle reaping (`3 min` ephemeral linger by default, `sessionIdleTtlMs` when `keepOpen: true`), automatic capacity reclaim of the oldest delivered `idle` (`keepOpen: false`) session when `maxActiveSessions` is full, `Stop`-hook unresponsive fallback, and error teardown share a single `closePromise`-serialized `finalizeClose` routine in `SessionPool` that records a terminal `cancelled` turn entry (preserving any partial output) whenever an active turn is interrupted by close.
  - Settled and force-cancelled (`handleClosed`) turns flush to `RetainedTranscriptStore` *before* marking the session closed, falling back per turn to RAM if disk persistence fails. When `retainTranscripts` is `false`, any unexpired, uncollected (or only partially paged) final turn output stays buffered in memory and blocks daemon idle shutdown until full MCP retrieval or `sessionIdleTtlMs` expiry.
- **Pre-IPC UTF-8 bounding & model context isolation**: `SessionPool.buildSnapshot` enforces UTF-8 byte caps (`<= 24 KiB` running/action frames; `<= 16 KiB` inline terminal output) before IPC serialization and strips child thoughts, tool calls, and partial streaming text from model-visible responses (see [MCP tools](mcp-tools.md) for the authoritative status and delivery contract).

## Driver contract (`SubagentDriver`) and permission supervision

- **`SubagentDriver` interface (`packages/core/src/types.ts`)**: Each protocol adapter implements `driverId`, `listTargets`, `probeCatalog`, optional `resolveOpenDefaults`, optional `listNativeSessions`, and `openSession(spec, sink, signal)` returning a `DriverSessionHandle` (`startTurn`, `interruptTurn`, `close`, plus optional `steerTurn`, `validateTierChange`, and `applySessionDefaults`). Drivers communicate upward exclusively through `DriverSessionSink` (`emit`, `evaluateAccess`, `requestAction`, `revokeActionByProviderKey`, `getMaxPermissionTier`, `onClosed`) and `DriverOpenSpec` callbacks (`onCatalogObserved`, `onHistoryHydrated`).
- **Canonical path containment & process supervision**: `evaluatePermissionPolicy` (`packages/core/src/permissions/policy.ts`) canonicalizes symlinks, Windows drive roots, 8.3 short names, and forward/backslash UNC shares against `cwd` + `additionalDirectories` before auto-allowing reads or workspace writes. `spawnSupervisedProcess` (`packages/core/src/process/supervisor.ts`) isolates child process groups on POSIX (`detached: true` + `pids-v<v>/` crash ledger) and assigns child trees on Windows to a kernel Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) so `finalizeClose` and daemon crashes leave zero orphan processes.

## Authority, ownership, and cancellation isolation

1. **UI capability negotiation (`io.modelcontextprotocol/ui`)**: Non-UI MCP hosts never see `panel`, `view_transcript`, or `app_*` tools in `tools/list`, preventing CLI models from invoking app-scoped helpers.
2. **Global, conversation, and capability-bound ownership**: Unscoped `global` panel launches access only `GlobalPanelSnapshot` (zero session or conversation data), and unscoped `view_transcript` launches without both `_meta` identity and a concrete `.subagent` file capability return an empty bootstrap (never enumerating recent sessions across owners or sharing focus across conversations). Sessions authorize `ownerConversationId` and any distinct `authorizedWorkerIds` (`activeId !== rootId`) across live and retained stores, strictly rejecting cross-conversation attachment (`resumeNativeSessionId` / `importNativeSession`) to any `(driver, targetId, nativeSessionId)` already held by another conversation, and enforcing a shared POSIX state-directory ownership/mode check (`0700` on native POSIX filesystems; UID + non-symlink check on WSL `/mnt/<drive>/` DrvFs mounts lacking POSIX mode bits) on both daemon startup and client connect; mutating session and conversation-override RPCs require verified `_meta` identity on `--shared` transports, `_meta`-less file views (or dedicated fallback views) accept the session-bound `viewToken` stored in the private `0600` `.subagent` routing stub (always rejecting mismatched explicit `_meta` conversations), and CLI background waiters (`wait-entry.mjs`) require the session-bound `waitToken` minted on `run`/`send` to read outputs/approvals or acknowledge delivery. Note on local OS trust boundary: `_meta` owner checks and capability tokens enforce strict isolation across MCP tool callers; arbitrary local OS processes running under the same user UID inherently share user-level filesystem and local socket access.
3. **Wait detach vs. `Stop` cancellation**: MCP `notifications/cancelled` detaches only the local waiter (`rpc.cancel`) and stops any active `notifications/progress` heartbeat without killing background turns, whereas `hook-stop.mjs` (`USER_CANCELED`) invokes `sessions.interruptByOwner` scoped to `{ conversationId, driver }`.

# Architecture

[Plugin guide](../README.md) | [Configuration](configuration.md) | [MCP tools](mcp-tools.md) | [Drivers](drivers.md) | [Development](development.md)

`tools/harness-plugins/` provides a shared TypeScript runtime and host-specific plugin bundles so coding harness **B** (such as Antigravity App or CLI) can orchestrate coding harness **A** (ACP-compatible harnesses or OpenAI `codex app-server --stdio`) as a persistent, stateful, bidirectional subagent across Linux, macOS, Windows, and WSL.

## Architectural layers

```text
┌────────────────────────────────────────────────────────────────────────────┐
│ Host Harness B (Antigravity App w/ MCP Apps UI · Antigravity CLI text)     │
│ Background workers (codex-worker / acp-worker) · Inline Cards · Side Panel │
└───────────────────┬─────────────────────────────────────────┬──────────────┘
                    │ MCP JSON-RPC 2.0 (stdio)                │ Stop hook JSON (stdin)
┌───────────────────▼───────────────────────┐ ┌───────────────▼──────────────┐
│ @hagency/subagent-host-mcp (mcp-server)   │ │ hook-stop.mjs (fast-path)    │
│ UI capability gate · _meta owner gate ·   │ │ Zero heavy imports ·         │
│ Generated self-contained UI HTML assets   │ │ sessions.interruptByOwner    │
└───────────────────┬───────────────────────┘ └───────────────┬──────────────┘
                    └────────────────────┬────────────────────┘
                                         │ NDJSON over UDS / Versioned Win32 Named Pipe (v7)
┌────────────────────────────────────────▼───────────────────────────────────┐
│ Shared Detached Session Daemon (daemon-main.ts + @hagency/subagent-core)   │
│ daemon.hello check · SessionPool · RetainedTranscriptStore (transcripts-v7)│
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
| `@hagency/subagent-core` | *(none — zero external runtime dependencies)* | `SessionPool`, `RetainedTranscriptStore`, `ConversationDefaultsStore`, `CatalogCacheStore`, 6-layer choice resolver, CAS config writer, IPC daemon server/client (`v7`), NDJSON framer, symlink/UNC path validator, WSL/Windows interop, and process-group supervisor. |
| `@hagency/subagent-driver-acp` | `@hagency/subagent-core` | ACP client adapter (`@agentclientprotocol/sdk`), tolerant NDJSON stream, preset/profile discovery, live `configOptions` sync, Chooser Guard, and `_session/steering`. |
| `@hagency/subagent-driver-codex` | `@hagency/subagent-core` | Direct JSON-RPC 2.0 wire peer for `codex app-server --stdio`, native + WSL->Windows discovery, `windowsSandbox` readiness/fallback, `model/list` catalog probe, and reverse approval/question handlers. |
| `@hagency/subagent-panel-ui` | *(build-time asset bundler only; zero staged runtime dependencies)* | Preact + `@modelcontextprotocol/ext-apps` single-file HTML builder producing `card.html` (`<= 48 KiB`) and `panel.html` (`<= 96 KiB`) into `packages/host-mcp/src/generated/ui-assets.ts`. |
| `@hagency/subagent-host-mcp` | `@hagency/subagent-core`, lazy dynamic `import()` of `driver-acp` and `driver-codex` in `daemon-main.ts` | Zero-SDK stdio MCP server (`mcp-server.ts`), UI resource/tool gating, detached daemon entrypoint (`daemon-main.ts`), and zero-package-import `Stop` hook (`hook-stop.ts`). |

## Shared Session Daemon, `SessionPool`, and `RetainedTranscriptStore`

A single user-scoped detached daemon (`DAEMON_PROTOCOL_VERSION = 7`) owns live child handles in memory and coordinates bounded retained turn records on local storage:

- **Versioned endpoint isolation**: `DaemonClient` connects to `daemon-v7.sock` (`$XDG_RUNTIME_DIR/hagency-subagent` or `/tmp/hagency-subagent-<uid>` on POSIX) or `\\.\pipe\hagency-subagent-<id>-v7` on Windows (including custom `--state-dir` hashes) so rolling protocol upgrades never collide with older daemons.
- **Separated process lifetime vs. transcript retention**:
  - Live child subprocesses, active `2 MiB` event rings, and warm `idle` handles live in `SessionPool` memory and release their capacity slot immediately upon `close()`.
  - When `retainTranscripts` is `true` (default), `RetainedTranscriptStore` (`<stateDir>/transcripts-v7/<sessionId>/`) indexes closed sessions in memory and persists owner-bound per-turn metadata, immutable per-turn `output.txt` (`<= 2 MiB` UTF-8), and linear-compacted `events.ndjson` (`<= 512 KiB` UTF-8 with explicit `gap` markers) across `close()` and daemon restarts (`<= 64` closed sessions / `<= 64 MiB` / `24 h` TTL), removing associated `.codex-subagent` / `.acp-subagent` routing stubs upon eviction.
- **Pre-IPC UTF-8 bounding & model context isolation**: `SessionPool.buildSnapshot` enforces UTF-8 byte caps (`<= 24 KiB` running/action frames; `<= 16 KiB` inline terminal output) before IPC serialization and strips child thoughts, tool calls, and partial streaming text from model-visible responses.

## Driver contract (`SubagentDriver`) and permission supervision

- **`SubagentDriver` interface (`packages/core/src/types.ts`)**: Each protocol adapter implements `driverId`, `listTargets`, `probeCatalog`, optional `resolveOpenDefaults`, and `openSession(spec, sink, signal)` returning a `DriverSessionHandle` (`startTurn`, `interruptTurn`, `close`, plus optional `steerTurn`, `validateTierChange`, and `applySessionDefaults`). Drivers communicate upward exclusively through `DriverSessionSink` (`emit`, `evaluateAccess`, `requestAction`, `revokeActionByProviderKey`, `getMaxPermissionTier`, `onClosed`).
- **Canonical path containment & process supervision**: `evaluatePermissionPolicy` (`packages/core/src/permissions/policy.ts`) canonicalizes symlinks, Windows drive roots, 8.3 short names, and forward/backslash UNC shares against `cwd` + `additionalDirectories` before auto-allowing reads or workspace writes. `spawnSupervisedProcess` (`packages/core/src/process/supervisor.ts`) isolates child process groups on POSIX (`detached: true` + `pids-v7/` crash ledger) and assigns child trees on Windows to a kernel Job Object (`JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE`) so `close()` and daemon crashes leave zero orphan processes.

### Session lifecycle state machine

| State | Meaning | Active pool slot held? |
| --- | --- | --- |
| `starting` | Child process spawn and protocol initialization (`openSession`) in progress. | Yes |
| `running` | A prompt turn (`turn-N`) is actively executing on the child harness. | Yes |
| `requires_action` | Turn is paused waiting for parent or UI resolution (`permission`, `user_input`, or `elicitation`). | Yes |
| `idle` | Turn settled cooperatively (`completed`, `cancelled`, `max_tokens`, `max_turn_requests`, `refusal`); warm handle ready for `resume`. | Yes |
| `failed` | Startup error, unrecoverable turn error, or unexpected child exit; child handle disposed, turn diagnostic retained. | No |
| `closing` | `close()` or unresponsive-interrupt teardown in progress (`handle.close()` + process-group reap). | Yes |
| `closed` | Child process group terminated and active ring freed; retained turn outputs/timeline remain queryable by the owning conversation in `RetainedTranscriptStore`. | No |

## Authority, ownership, and cancellation isolation

1. **UI capability negotiation (`io.modelcontextprotocol/ui`)**: Non-UI MCP hosts never see `panel`, `view_transcript`, or `app_*` tools in `tools/list`, preventing CLI models from invoking app-scoped helpers.
2. **Global vs. conversation ownership**: Unscoped `global` panel launches access only `GlobalPanelSnapshot` (zero session or conversation data; see [Configuration](configuration.md) for the CAS preference and ceiling contract). Every session and conversation-override RPC requires verified `_meta` conversation identity on `--shared` transports and re-authorizes `(expectedDriver, callerOwnerId)` at the daemon.
3. **Wait detach vs. `Stop` cancellation**: MCP `notifications/cancelled` detaches only the local waiter (`rpc.cancel`) without killing background turns, whereas `hook-stop.mjs` (`USER_CANCELED`) invokes `sessions.interruptByOwner` scoped to `{ conversationId, driver }` (reaping any handle that fails to settle cooperatively within `5 s`).

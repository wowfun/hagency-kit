# Architecture

[Plugin guide](../README.md) | [Configuration](configuration.md) | [MCP tools](mcp-tools.md) | [Drivers](drivers.md) | [Development](development.md)

`tools/harness-plugins/` provides a shared TypeScript runtime and host-specific plugin bundles so coding harness **B** (initially Antigravity `agy`) can orchestrate coding harness **A** (ACP-compatible harnesses such as `dsh`, `agy`, `opencode`, `codex-acp`, `gemini`, or OpenAI `codex app-server --stdio`) as a persistent, stateful, bidirectional subagent across Linux, macOS, Windows, and WSL.

## Architectural layers

```text
┌──────────────────────────────────────────────────────────────────────────┐
│ Host Harness B (Antigravity IDE / agy CLI)                               │
│ Direct MCP tools · Background workers (acp-worker / codex-worker) · Stop │
└───────────────────┬─────────────────────────────────────────┬────────────┘
                    │ MCP JSON-RPC 2.0 (stdio)                │ Stop hook JSON (stdin)
┌───────────────────▼───────────────────────┐ ┌───────────────▼────────────┐
│ @hagency/subagent-host-mcp (mcp-server)   │ │ hook-stop.mjs (fast-path)  │
│ Per-call _meta owner · notifications/     │ │ Zero heavy imports ·       │
│ cancelled · single-channel text snapshots │ │ conversation.cancel RPC    │
└───────────────────┬───────────────────────┘ └───────────────┬────────────┘
                    └────────────────────┬────────────────────┘
                                         │ NDJSON over Unix Domain Socket / Win32 Named Pipe
┌────────────────────────────────────────▼─────────────────────────────────┐
│ Shared Detached Session Daemon (daemon-main.ts + @hagency/subagent-core) │
│ Single-instance lock · Lazy driver loader · SessionPool (in-memory)      │
│ 4-tier permission policy · Symlink-safe path containment · WSL interop   │
└───────────────────┬─────────────────────────────────────────┬────────────┘
                    │ driverId="acp"                          │ driverId="codex"
┌───────────────────▼───────────────────────┐ ┌───────────────▼────────────┐
│ @hagency/subagent-driver-acp              │ │ @hagency/subagent-driver-  │
│ @agentclientprotocol/sdk · Tolerant       │ │ codex                      │
│ NDJSON · Presets · _session/steering      │ │ codex app-server --stdio · │
│ · requestPermission & elicitation bridge  │ │ turn/steer · reverse RPCs  │
└───────────────────┬───────────────────────┘ └───────────────┬────────────┘
                    ▼                                         ▼
        Child ACP Subprocess Group                Child Codex Subprocess Group
     (POSIX PGID / WSL interop / Win32)        (ephemeral thread · native sandbox)
```

### Enforced package boundaries

TypeScript project references (`tsc -b`) enforce a strict one-way dependency DAG:

| Package | Allowed workspace imports | Role |
| --- | --- | --- |
| `@hagency/subagent-core` | *(none — zero external runtime dependencies)* | `SessionPool`, IPC daemon server/client, NDJSON line framer, 4-tier permission engine, symlink/UNC path validator, WSL/Windows interop, and process-group supervisor. |
| `@hagency/subagent-driver-acp` | `@hagency/subagent-core` | ACP client adapter (`@agentclientprotocol/sdk`), tolerant stdout banner skipper, preset/profile discovery, mode negotiation, and `_session/steering`. |
| `@hagency/subagent-driver-codex` | `@hagency/subagent-core` | Direct JSON-RPC 2.0 wire peer for `codex app-server --stdio`, native + WSL->Windows discovery, jittered SQLite contention retry, and reverse approval/question handlers. |
| `@hagency/subagent-host-mcp` | `@hagency/subagent-core`, lazy dynamic `import()` of `driver-acp` and `driver-codex` in `daemon-main.ts` | Zero-SDK stdio MCP server (`mcp-server.ts`), detached daemon entrypoint (`daemon-main.ts`), and zero-package-import `Stop` hook (`hook-stop.ts`). |

Neither driver imports `host-mcp` or the other driver, and `@modelcontextprotocol/sdk` is restricted to `devDependencies` for end-to-end integration tests so shipped plugin bundles carry zero web-server or Express transitive dependencies.

## Shared Session Daemon and `SessionPool`

Host MCP servers and `Stop` hooks are short-lived or per-window processes, whereas subagent sessions must survive across multiple turns (`run` -> `wait` / `peek` / `steer` / `respond` -> `resume` -> `close`) and allow out-of-band cancellation from `Stop` hooks. A single user-scoped detached daemon (`DAEMON_PROTOCOL_VERSION = 5`) owns all live child handles in memory:

- **On-demand startup & single-instance lock**: `DaemonClient` connects to `daemon-v5.sock` (`$XDG_RUNTIME_DIR/hagency-subagent` or `/tmp/hagency-subagent-<uid>` with `0700` UID-verified permissions on POSIX; never on WSL `/mnt/*` DrvFs) or `\\.\pipe\hagency-subagent-<user>-v5` on Windows. Contenders re-attempt lock acquisition if an earlier launcher exits before binding, stealing dead-PID locks immediately.
- **Lazy driver loading**: `daemon-main.ts` wraps `acp` and `codex` in `createLazyDriver()`, deferring `@agentclientprotocol/sdk` / `zod` module loading until the first RPC actually targets that driver.
- **Separated process lifetime vs. transcript retention**:
  - Live child subprocesses, active `2 MiB` event rings, and warm `idle` handles live in `SessionPool` memory and release their capacity slot immediately upon `close()`.
  - When `retainTranscripts` is `true` (default), `RetainedTranscriptStore` (`<stateDir>/transcripts-v7/<sessionId>/`) indexes closed sessions in memory and persists owner-bound per-turn metadata, immutable per-turn `output.txt` (`<= 2 MiB` UTF-8), and linear-compacted `events.ndjson` (`<= 512 KiB` UTF-8 with explicit `gap` markers) across `close()` and daemon restarts (`<= 64` closed sessions / `<= 64 MiB` / `24 h` TTL), removing associated `.codex-subagent` / `.acp-subagent` routing stubs upon eviction.
- **Backpressure & framing**: Both MCP stdio and daemon IPC use `NdjsonLineFramer` (`32 MiB` max frame, discarding oversized line tails up to `\n` before resynchronizing), pause slow client sockets until `drain`, and cap concurrent in-flight IPC requests per socket (`64`).

### Session lifecycle state machine

`SessionPool` tracks seven `SessionState` values for every session:

| State | Meaning | Capacity slot held? |
| --- | --- | --- |
| `starting` | Child process spawn and protocol initialization (`openSession`) in progress. | Yes |
| `running` | A prompt turn (`startTurn`) is actively executing on the child harness. | Yes |
| `requires_action` | Turn is paused waiting for one or more parent `respond` calls (`permission`, `user_input`, or `elicitation`). | Yes |
| `idle` | Turn settled cooperatively (`completed`, `cancelled`, `max_tokens`, `max_turn_requests`, `refusal`); warm handle ready for `resume`. | Yes |
| `failed` | Startup error, unrecoverable turn error, or unexpected child exit; child handle is immediately disposed. | No |
| `closing` | `close()` in progress (`handle.close()` + process-group reap + any cancelled startup teardown). Late turn completions arriving during `closing` are discarded. | Yes |
| `closed` | Child process group terminated and event ring freed; lightweight `SessionSummary` retained for up to `60 s`. | No |

## Conversation ownership and cancellation propagation

A single Antigravity MCP server process can multiplex tool calls from multiple concurrent conversations. Ownership and cancellation are isolated at three levels:

1. **Initialization-time transport mode & `_meta` identity**: Each MCP stdio server determines at startup whether it is dedicated (`ANTIGRAVITY_CONVERSATION_ID` or single-client default) or multiplexed (`--shared` in `mcp_config.json`). Multiplexed transports require `_meta["antigravity.google/root_conversation_id"]` or `_meta["antigravity.google/conversation_id"]` on every call from call #1, storing root visibility on `ownerConversationId` and tracking the active turn's caller on `activeTurnWorkerId` across both `run` and `resume`.
2. **Abandoned MCP wait cancellation (`notifications/cancelled`)**: When the MCP host cancels an in-flight `run`, `resume`, `wait`, or `respond` tool call, `mcp-server.ts` aborts that call's local `waitSignal` and sends IPC `rpc.cancel` to detach the daemon waiter immediately **without** killing the underlying background subagent turn.
3. **Host `Stop` hook (`hook-stop.mjs`)**: When the user cancels a host conversation (`USER_CANCELED`), `hook-stop.mjs` checks `daemon-v6.sock` and sends `sessions.interruptByOwner` scoped to `{ conversationId, driver }`. Matching `activeTurnWorkerId === conversationId || ownerConversationId === conversationId` ensures stopping a child worker cancels only turns actively driven by that worker, whereas stopping the root conversation cancels all sessions under that root.

## Driver contract (`SubagentDriver`)

Adding a new child harness protocol requires implementing `SubagentDriver` in its own package without modifying `SessionPool` or `host-mcp`:

| Interface | Responsibility |
| --- | --- |
| `SubagentDriver` | Optional `resolveOpenDefaults?(config)` plus `listTargets(cwd?, pluginDataDir?, callerEnv?)` and `openSession(spec, sink, signal?) -> Promise<DriverSessionHandle>`. |
| `DriverSessionSink` | Callback channel into `SessionPool`: `emit(payload)` for streaming deltas/tools/plans, `onClosed?(diagnostic)` for unexpected idle child exits (routed through `handle.close()`), `getMaxPermissionTier()` for live ceiling checks, `evaluateAccess({ operation, paths, scopeKey }) -> 'allow' \| 'escalate'`, and `requestAction(req) -> Promise<PendingActionResolution>`. |
| `DriverSessionHandle` | Owns the live child connection: `validateTierChange?(nextTier)`, `startTurn(prompt, tier, signal)`, optional `steerTurn?(message)`, `interruptTurn()`, and `close()`. |

## Permission model and process supervision

- **4-tier policy mirroring**: Callers pass `permissionTier` (`read-only`, `workspace-write`, `auto-review`, `full-access`), clamped on every `run` and `resume` against trusted `maxPermissionTier`. `SessionPool.enqueueTurn` updates `session.permissionTier` **before** invoking `handle.startTurn` so inline `evaluateAccess` and `rememberedScopes` immediately reflect per-turn downgrades.
- **Left-to-right symlink & UNC containment**: `isPathWithinAllowedRoots` resolves path segments left-to-right on disk before applying `..` (preventing `symlink_to_outside/..` escapes on both live and dangling links/junctions), uses one unified Windows drive/UNC root parser (`\\server\share` and `//server/share`), re-verifies live canonical targets on remembered path grants, and fails closed on foreign WSL distro UNC paths (`\\wsl.localhost\OtherDistro\...`).
- **Persistent session-grant tracking**: If a user explicitly selects an agent-side persistent grant (`allow_always`, `acceptForSession`, or session-scoped `item/permissions/requestApproval`), the driver marks `hasAgentSidePersistentGrant = true` and blocks subsequent in-place downgrades on that session.
- **Process-tree reaping**: On POSIX/WSL, children spawn in isolated process groups (`detached: true`), record `{ pid, pgid, startToken, daemonPid, daemonStartToken }` in `pids-v6/` (retained until `-pgid` is empty), and verify `/proc/<pid>/stat` start-time tokens before signaling `-pgid`. On native `win32`, `supervisor.ts` unwraps standard npm `.cmd` shims and launches children inside a dedicated `JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE` Windows Job Object (with parent-handle crash watch) so normal and abnormal exits reap the full process tree in milliseconds without machine-wide process scans.

## Self-contained plugin runtime staging

Antigravity plugins execute directly from `~/.gemini/config/plugins/<name>/` without running package managers at install time. `scripts/stage-agy-plugins.mjs` compiles workspace TypeScript via `tsc -b` (`ES2024` / `NodeNext`) and materializes a deterministic, symlink-free `scripts/runtime/` directory inside each plugin (`runtime/package.json` + `runtime/dist/` + locked production `node_modules/`), swapping `.runtime-staging-*` into place via atomic `renameSync`.

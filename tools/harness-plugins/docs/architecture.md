# Architecture

[Plugin guide](../README.md) | [Configuration](configuration.md) | [MCP tools](mcp-tools.md) | [Drivers](drivers.md) | [Development](development.md)

`tools/harness-plugins/` ships a unified TypeScript runtime and the **`agy-extra-harness`** Antigravity plugin (`agy-extra-harness_ext`) so a host coding harness can both **delegate structured subagent tasks** (`role: "subagent"`) and provide **user-driven extra-agent chat** (`role: "side_chat"` across the full-page **Extra Harness** workbench, the **Extra Side Chat** side/companion pane with removable context-seed pills, and the `agx` / `side-extra` standalone terminal REPL) over ACP and OpenAI `codex app-server --stdio` across Linux, macOS, Windows, and WSL.

## Architectural layers

```text
┌────────────────────────────────────────────────────────────────────────────┐
│ Host Surfaces (Antigravity App MCP Apps · Antigravity CLI · Terminal REPL) │
│ Extra Harness · Extra Side Chat · Inline Cards · Viewer · side-entry REPL  │
└─────────┬──────────────────────────────┬────────────────────────┬──────────┘
          │ MCP JSON-RPC 2.0 (stdio)     │ Stop hook (stdin)      │ Direct CLI
┌─────────▼──────────────────┐ ┌─────────▼────────────┐ ┌─────────▼──────────┐
│ @hagency/subagent-host-mcp │ │ hook-stop.mjs        │ │ side-entry.mjs &   │
│ 3-URI view boot + leases   │ │ owner_interrupt      │ │ wait-entry.mjs     │
│ _meta lease gate · seeds   │ │ (subagent role only) │ │ direct_cli/waiter  │
└─────────┬──────────────────┘ └─────────┬────────────┘ └─────────┬──────────┘
          └──────────────────────────────┼────────────────────────┘
                                         │ NDJSON over UDS / Named Pipe (v2)
┌────────────────────────────────────────▼───────────────────────────────────┐
│ Shared Detached Session Daemon (daemon-main.ts + @hagency/subagent-core)   │
│ OpaqueCallerPrincipal · Pre-Projection Auth · NativePrivacyTombstones      │
│ SessionPool (Per-Session Transition Chain + Generation Fence + Handoff)    │
│ Scoped Choice Resolver (chat/subagent) · JSONL RetainedStore · CatalogCache│
└───────────────────┬─────────────────────────────────────────┬──────────────┘
                    │ driverId="acp"                          │ driverId="codex"
┌───────────────────▼───────────────────────┐ ┌───────────────▼──────────────┐
│ @hagency/subagent-driver-acp              │ │ @hagency/subagent-driver-    │
│ @agentclientprotocol/sdk · agy/dsh/       │ │ codex                        │
│ opencode/codex-acp/gemini · _steering     │ │ codex app-server --stdio     │
└───────────────────────────────────────────┘ └──────────────────────────────┘
```

### Enforced package boundaries

| Package | Allowed workspace imports | Role |
| --- | --- | --- |
| `@hagency/subagent-core` | *(none — zero external runtime dependencies)* | `OpaqueCallerPrincipal` & RBAC policy matrix, `SessionPool` (`LogicalSession`, per-session `transitionChain`, generation-fenced driver handles, bounded segment-offset ledger, isolated `transcriptReadWaiters` long-poll, authorized workspace skill & file discovery, `<= 64 KiB` CSPRNG nonce handoff), coalesced JSONL `RetainedTranscriptStore` (`transcripts-s2`), durable `NativePrivacyTombstones`, `WorkspaceRegistryStore` & `host-directories`, in-memory `CatalogCache`, role-scoped agent/choice resolver, atomic config patch writer, versioned IPC server/client (`DAEMON_PROTOCOL_VERSION = 2`), symlink/UNC path containment, WSL/Windows interop, and process-group supervisor. |
| `@hagency/subagent-driver-acp` | `@hagency/subagent-core` | ACP client adapter (`@agentclientprotocol/sdk`), tolerant NDJSON framing, preset/custom profile discovery, live `configOptions` sync, Chooser Guard, `session/list` + `session/load` hydration, and `_session/steering`. |
| `@hagency/subagent-driver-codex` | `@hagency/subagent-core` | Direct JSON-RPC 2.0 wire peer for `codex app-server --stdio`, native + WSL->Windows discovery, `windowsSandbox` readiness/fallback, `model/list` catalog probe, `turn/steer`, and reverse approval/question handlers. |
| `@hagency/subagent-panel-ui` | *(build-time asset bundler only; zero staged runtime dependencies)* | Bundles single-file `card.html`, `viewer.html`, and `workbench.html` from upstream `pretty-aui` `web-dom` recipes (`session-panel`, `session-organizer`, `session-card`, `workbench-shell`, `workspace-picker`, `directory-picker`, `settings-dialog`) and `@pretty-aui/session`. |
| `@hagency/subagent-host-mcp` | `@hagency/subagent-core`, lazy dynamic `import()` of `driver-acp` and `driver-codex` in `daemon-main.ts` | Zero-SDK stdio MCP server (`mcp-server.ts`), two-legged view-boot lease registry, main-chat seed snapshot cache, `wait-cli.ts`, `side-cli.ts` (`side-entry.mjs` REPL), detached daemon entrypoint (`daemon-main.ts`), and zero-import fast-path `Stop` hook (`hook-stop.ts`). |

## Trust boundaries, per-view capability leases, and authorization matrix

### 1. Security boundaries

1. **OS same-UID boundary**: Enforced by the detached daemon (`0700` UID-verified runtime/persist directory on POSIX/WSL; current-user SID NTFS DACL and named pipe on Windows). MCP `_meta` is a confused-deputy guard on shared MCP stdio transports, not an authentication barrier against arbitrary same-UID local processes (`agx` CLI).
2. **Host MCP Apps UI/model boundary**: On GUI connections negotiating `io.modelcontextprotocol/ui`, the host hides `visibility: ["app"]` tools from models, withholds `structuredContent` and JSON-RPC `_meta` from model transcripts, isolates each view in a unique/opaque iframe origin, and fetches `resources/read` per view open.
3. **Resource-class isolation & two-legged view activation (`mcp-server.ts`)**:
   - Three distinct UI resources enforce maximum view capability by URI: `ui://extra/workbench.html` (`open_side_chat`), `ui://extra/viewer.html` (`view_transcript`), and `ui://extra/card.html` (`run` / `send`).
   - `resources/read` (rejecting requests carrying agent `progressToken` or `workerId` `_meta`) embeds a stateless HMAC-SHA256 signed `viewClass`-bound `bootNonce` (`bn1_<viewClass>_<issuedAt>_<nonce>_<hmac>`, keyed by `<persistDir>/ui-boot-secret.key` `0600` so open tabs can reconnect cleanly across MCP server restarts) into `<meta name="extra-view-boot">`, which the client caches in closure memory and scrubs from the DOM on boot.
   - Entrypoint tools (`open_side_chat`, `view_transcript`, and `run`/`send` card bootstrap) emit a stateless HMAC-SHA256 signed `launchTicket` (`lt1_<payloadB64Url>_<hmac>`, keyed by `<persistDir>/ui-boot-secret.key` `0600`, `7 d` default TTL, reusable across inline trajectory remounts, disclosure expand/collapse, virtualized scrolling, and MCP server restarts; `open_side_chat` returns zero sessions, paths, or settings).
   - Because Antigravity's webview-to-LanguageServer MCP App bridge strips iframe-supplied `params._meta` on `tools/call` (reserving backend `params._meta` strictly for host-attested `conversationId` / `progressToken`) and forwards only `{ name, arguments }`, all `app_*` tools (`visibility: ["app"]`, hidden from models and omitted from conversation trajectory) carry their handshake and lease token inside a declared schema envelope `arguments.__viewAuth` (with fallback to `_meta["extra.hagency/activate"]` / `_meta["extra.hagency/leaseToken"]` on direct SEP-1865 `AppBridge` transports). `consumeViewAuthEnvelope` strips `__viewAuth` from `arguments` at `handleCallTool` ingress before any handler, daemon RPC, or logger executes; bare top-level `leaseToken`, `bootNonce`, and `launchTicket` fields remain rejected (`AUTH_POLICY_VIOLATION`), and zero tokens ever appear in `CallToolResult.content`, `stderr`, or browser `console`.
   - After `app.connect()`, the iframe calls `app_activate_view` passing `(bootNonce, launchTicket, hostSurfaceCaps)` via `arguments.__viewAuth`. Only when `bootNonce.viewClass === launchTicket.ticketClass` does `mcp-server` issue a lease (`workbench`, `session_scoped`, `readonly_viewer`, or `card_scoped`, `30 m` sliding / `24 h` absolute expiry, `<= 128` active leases). When a subsequent `app_*` call encounters `UI_LEASE_EXPIRED` or `UI_LEASE_REQUIRED` (after prolonged inactivity or an MCP server restart), `McpAppClient` coalesces concurrent callers onto one silent background re-activation (`open_side_chat` / `view_transcript` -> `app_activate_view`, or stateless `launchTicket` re-activation for inline cards) and automatically retries the in-flight RPC without displaying a lease banner or disturbing open dialogs, unsent drafts, or staged attachments. Per-call conversation ownership (`currentCallOwnerId`) is resolved fresh from each `tools/call`'s host `_meta`, never frozen at lease issuance.

### 2. Four view modes and `OpaqueCallerPrincipal` matrix

| View / Principal | Resource / Surface | Lease / Principal Scope | Mounted UI Shell | Permitted Operations |
| :--- | :--- | :--- | :--- | :--- |
| **Workbench (`Extra Harness` / `Extra Side Chat`)** | `ui://extra/workbench.html` | `mcp_app` (`appScope: "workbench"`, dynamic `verifiedOwnerConversationId?`) | `mountWorkbenchShell` (tree + `Pinned` + primary + tabbed right `CompanionDock` with Side Chat, `Files`, & per-file viewer/editor + settings) | Full `ui_private` `side_chat` (`0` `local_cli` access); directory browse/mkdir/workspace registry; authorized non-root workspace file browsing/reading/atomic editing/pinning (`app_list_workspace_directory`, `app_read_workspace_file`, `app_write_workspace_file`, `app_update_pinned_file`) and profile-keyed file & skill discovery (`app_search_workspace_files`, `app_list_slash_items`, including user-home skills); global settings; `subagent` read/`steer`/`interrupt`/`respond` + stale-wake dismiss (`close`, `delete`, and choice edits denied; `ack_wake` and idle `ui_followup_send` allowed **only** when per-call `verifiedOwnerConversationId === delegationOwnerId`). |
| **Session Viewer (same-owner `.extra-agent`)** | `ui://extra/viewer.html` | `mcp_app` (`appScope: "session_scoped"`, `boundSessionId`) | Single `mountSessionPanel` (no tree, split, settings, or directory picker) | Strictly `boundSessionId` (`subagent`): read, `steer`, `interrupt`, `respond`, same-owner `ack_wake` / `ui_followup_send`, and bound-session workspace file / workspace-local skill lookup when `send_turn \| steer_turn` is authorized (server-derived `cwd`, zero user-home skill scan). |
| **Readonly Viewer (token / cross-owner `.extra-agent`)** | `ui://extra/viewer.html` | `file_token_readonly` (`boundSessionId`, constant-time `viewToken`) | Single read-only `mountSessionPanel` (stored model/effort badges; zero `app_probe_catalog`) | Strictly `boundSessionId`: `read_transcript` (with `commands` stripped) and `read_turn_output` only (zero discovery tools; never upgrades). |
| **Inline Card (`run` / `send`)** | `ui://extra/card.html` | `mcp_app` (`appScope: "card_scoped"`, `boundSessionId`) | `mountSessionCard` | Strictly `boundSessionId`: `read_transcript(scope="card")` (`commands` stripped), `respond`, `interrupt`, same-owner `ack_wake`, `focus_transcript` (zero discovery tools). |
| **Root / Worker Model** | MCP `tools/call` | `mcp_model` (`ownerConversationId`, `workerConversationId?`) | *(headless MCP)* | Authorized `subagent` sessions only (workers restricted to `authorizedWorkerIds`); **`0` access to `side_chat`** (`AUTH_DENIED` / `AUTH_WORKER_FORBIDDEN`). |
| **Background Waiter** | `wait-entry.mjs` | `waiter` (`boundSessionId`, `waitToken`) | *(CLI stdout)* | `wait`, `inspect`, and `ack_delivery` on `boundSessionId` (`subagent`). |
| **Direct Terminal REPL** | `agx` / `side-extra` | `direct_cli` (`cliWorkspaceScopeId`, `allowUiPrivateAccess`) | *(terminal TTY)* | Full for `local_cli` sessions matching `cliWorkspaceScopeId`; accesses `ui_private` `side_chat` sessions only when `--ui` or `--session <uuid>` is explicitly passed. |
| **Stop Hook** | `hook-stop.mjs` | `owner_interrupt` (`ownerConversationId`) | *(hook stdin)* | `interrupt` on active `subagent` turns owned by `ownerConversationId` only. |

### 3. Pre-projection authorization and single-authority native binding privacy

- **Authorize before project**: Every session list, workspace group count, workspace `cwd` derivation, workspace file/skill discovery (including cache hits and `realpath` containment against symlink escapes), inline/polled `commands` projection (attached strictly to `(sessionId, nativeBindingGeneration)` with zero cross-session `targetId` cache), search, and native ACP session discovery filters candidates through caller authorization *before* aggregating, counting, or paginating. `local_cli` workspaces and sessions never enter UI workbench projections; `side_chat` and foreign-owner `subagent` sessions never enter `mcp_model` projections (no `boundElsewhere` oracle).
- **Single authority (`session.json` + synchronous native key reservations + durable `NativePrivacyTombstones`)**:
  - Live `LogicalSession` records (including synchronous pre-open `(driver, targetId, nativeSessionId)` reservations) and `RetainedTranscriptStore` `session.json` headers are the sole source of truth for existing sessions. When `retainTranscripts: false`, minimum ownership metadata (`role`, `sideChatAccess`, `delegationOwnerId`, `cliWorkspaceScopeId`) is recorded immediately in `NativePrivacyTombstones` upon provider ID binding so disabling transcript retention never weakens native history isolation across closes or restarts.
  - `<persistDir>/native-privacy-tombstones-s1.jsonl` (`<= 16,384` entries, append-only NDJSON journal with threshold compaction) is flushed synchronously *before* removing any `session.json` directory or attachment directory (`deleted_by_user`, `evicted_retained`, `retention_disabled`, `delivery_uncertain`); journal read/write errors fail closed rather than exposing unknown native IDs or deleting headers ahead of durable tombstones.
  - If capacity overflow evicts any tombstone (including `subagent` records), the **evicted entry's `(driver, targetId)`** is marked saturated (`saturatedTargets`), failing closed (`unknown => hide` for `mcp_model`) so forgotten native IDs never reclassify as public.

## Draft-to-materialized state machine, context seeds, and session invariants

### 1. Pane draft & session lifecycle state machine

| State | Owner | Transitions & invariants |
| --- | --- | --- |
| `draft_editing(pane, cwd)` | Client `PaneController` (`draftsByCwd`) | **Zero daemon session and zero disk writes.** Holds `{ cwd, userOverrides, resolvedDefaults, text, attachments, contextSeed, contextDismissed, submissionId }`. Responsive resizing (`< 768px` / `< 1024px`) parks/reveals panes via CSS visibility without unmounting DOM or dropping drafts/attachments. Switching `cwd` moves an unstarted draft while re-resolving non-overridden workspace defaults, preserving deliberate context dismissal, and never auto-carrying `main_chat` context into an unrelated workspace root. |
| `draft_submitting(pane, cwd, submissionId)` | Client + in-flight `app_send_session_message` | Optimistically projects the user turn and running pulse into the conversation stream while locking and collapsing the read-only composer (`hideWhileLocked` + full-opacity `sending` arc), transmitting explicit `{ cwd, agent, model, effort, permissionTier, contextSeed }` and a fresh opaque UUID `submissionId` (preserved across uncertain retries and rotated on commit or material edit). On success, applies the inline `transcript` page returned by `app_send_session_message`, transitions pane to `materialized(sessionId)`, activates `220 ms` burst polling, and commits **only** the draft matching `submissionId`; on error/timeout, aborts the optimistic turn and returns to `draft_editing` with text, attachments, and `submissionId` intact. |
| `starting` / `running` | Daemon `LiveLogicalSession` | Per-session `transitionChain` + generation counter serializes mutating operations (`send`, `updateChoices`, `close`, `delete`) and Reopens handles whenever launch identity (`agent`, `driver`, `targetId`, `runtime`, `cwd`, `executable`) changes, while keeping `interrupt`, `steer`, and `respond` out-of-band. Failed post-open initialization fences callbacks and tears down the opened driver handle before releasing its slot. **`launchContext` (`cwd` and `additionalDirectories`) and `reviewLocked` are permanently immutable** once materialized or native-bound. |
| `requires_action` | Daemon `LiveLogicalSession` | `respond` resolves pending approvals/questions out-of-band and resumes `running`; pending interactions are exempt from idle handle reaping; cross-conversation human approval on a `subagent` leaves turn delivery bound to `delegationOwnerId`. |
| `idle` / `failed` / `closed` | Daemon + `session.json` | Post-auth idempotency caches `(principalKey, op, targetId, submissionId)` with full content/policy digest verification (including attachment content SHA-256, `onApprovalRequest`, and `keepOpen`), and persists `lastSettledSubmission` + unacknowledged `pendingDelivery` (`turnId`, `expiresAt`, `waitTokenHash`) in `session.json` so retries and 24-hour wake/waiter collection survive warm-handle closes and daemon restarts (`daemonInstanceId` resets client revision watermarks on restart). Unfinished on-disk turns recover on cold reload as `interrupted` (`deliveryUncertain: true`), never synthesized success. |

### 2. Symmetric reference-only context seeds (`main_chat` & `peer_session`)

- Clients never upload context seed text. `app_activate_view` (`entrypoint === "aux_pane"`) and `app_preview_context_seed` compute sanitized user/assistant text (`<= 20 KiB` UTF-8, zero tool outputs) on the server, returning `{ source, throughByteOffset | throughSeq, digest, messageCount, byteLength }`.
- First-turn `app_send_session_message` commits `{ mode: "none" }`, `{ mode: "main_chat", ownerConversationId, throughByteOffset, digest }` (verified against live `_meta` owner and host transcript bytes `0..throughByteOffset`), or `{ mode: "peer_session", sourceSessionId, throughSeq, digest }` (re-authorizing `read_transcript` on `sourceSessionId` up to `throughSeq`). Any digest mismatch or missing source fails closed with `STALE_CONTEXT_SEED` without losing the user's draft.

### 3. Handle generations, portable handoff, and coalesced JSONL persistence

1. **Per-generation provenance & tombstones**: Each `NativeSessionBinding` records `{ generation, provenance: "native" | "fresh_handoff", driver, targetId, nativeSessionId?, turnRange, tombstone?: "delivery_uncertain" }`. Mid-turn disconnects after prompt dispatch terminate the subprocess group, fence callbacks, and permanently tombstone that `nativeSessionId`.
2. **Bounded CSPRNG 128-bit nonce handoff (`<= 64 KiB`, zero tool output)**: Live `tool_call` transcript events preserve structured `presentation` (`terminal`, `diff`, `read`, `search`, `web`), formatted `inputText` (`<= 32 KiB`), and `outputSnapshot` / `outputDelta` (`<= 64 KiB`) strictly for UI transcript rendering, while cross-agent switches and non-resumable cold reopens wrap only projected turn `promptText` + `outputText` in `<<<EXTRA_CONTEXT_HANDOFF_${nonce}>>>...<<<END_EXTRA_CONTEXT_HANDOFF_${nonce}>>>` followed by `<<<ACTIVE_USER_REQUEST_${nonce}>>>...<<<END_ACTIVE_USER_REQUEST_${nonce}>>>`.
3. **Coalesced JSONL persistence & quota safety**: `RetainedTranscriptStore` persists one `session.json` + one append-only `log.jsonl` per materialized or native-bound session (`0`-turn unbound sessions are never written to disk), bounded to `<= 64` closed sessions, `<= 64` turns/session (`<= 16 MiB` UTF-8/turn), `<= 512` events/session, and a `7 d` TTL. `.extra-agent` routing stubs (`session-<uuid>.extra-agent`) are emitted strictly for `role === "subagent"`.

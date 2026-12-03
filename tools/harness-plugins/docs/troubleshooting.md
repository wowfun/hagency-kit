# Troubleshooting

[Plugin guide](../README.md) | [Architecture](architecture.md) | [Configuration](configuration.md) | [MCP tools](mcp-tools.md) | [Drivers](drivers.md)

## Common symptoms

| Symptom | Cause and resolution |
| --- | --- |
| MCP server fails to start in Linux / WSL Desktop (`node: not found`) | Desktop launchers often do not source `~/.bashrc` or `~/.nvm/nvm.sh`, while `mcp_config.json` and `hooks.json` invoke `node` directly for cross-platform portability. Symlink Node into `~/.local/bin` (`ln -sf "$(command -v node)" ~/.local/bin/node`) and ensure `~/.local/bin` is in your session `PATH`. |
| `SessionPool capacity reached (16 active sessions)` | Both `idle` and `requires_action` sessions hold capacity slots until closed or expired (`sessionIdleTtlMs`). Call `list_sessions`, `close` finished sessions, or raise `maxActiveSessions` in `~/.config/hagency/subagents.json`. |
| `cannot switch to "<tier>" in-place; start a new session with run instead` | Targets with static spawn-time isolation (`opencode` `OPENCODE_PERMISSION` buckets or `agy --dangerously-skip-permissions`), custom ACP targets without runtime modes, or sessions that granted a persistent agent-side permission (`allow_always` / `acceptForSession`) cannot safely change privilege boundaries mid-session. Call `close` and start a new session via `run`. |
| `has no one-shot allow option ... pass decision="selected" with an explicit optionId` | The child ACP agent offered `allow_always` / `reject_*` options without an `allow_once` option. `respond` refuses to silently substitute a persistent grant or rejection when `decision="approved"` is passed — inspect `options` in the `requires_action` block and pass `decision="selected"` with the chosen `optionId` or `decision="denied"`. |
| `does not advertise a read-only/plan mode` | `permissionTier="read-only"` was requested on an ACP target that neither advertises a `plan` / `read-only` mode in `session/new` nor sets `"enforcesReadOnly": true` in trusted `acp.targets.<id>`. Add `"enforcesReadOnly": true` only if the target binary enforces read-only sandboxing itself, or use `"workspace-write"` (where all writes/commands still require verified policy checks). |
| Configured `acp.defaultTarget` fails on `run` | `acp.defaultTarget` points to an unregistered profile ID or a preset whose binary is not installed. Run `list_targets` to inspect available IDs or update `acp.defaultTarget` in `~/.config/hagency/subagents.json` / `.agents/subagents.json`. |
| WSL does not pick up Windows `codex.exe` or `.codex` auth | Ensure `runtime` is `"auto"` or `"windows"` (not `"native"` or `"wsl"`), verify WSL interop can execute `/mnt/c/Windows/System32/cmd.exe`, or set `"codex": { "commands": { "windows": "C:\\path\\to\\codex.exe" } }` in `~/.config/hagency/subagents.json`. |
| `cwd is required and must be a non-empty string` | Always pass the target project's absolute `cwd` when calling `run`. |
| `Session <id> belongs to a different host conversation` (or `different driver`) | `sessionId` values are strictly isolated per host conversation (`_meta["antigravity.google/root_conversation_id"]`) and per plugin driver (`acp` vs `codex`). Call `list_sessions` to view sessions owned by the current conversation. |
| `Daemon startup failed` or `Daemon closed IPC socket` | Inspect the rolling `64 KiB` daemon log (`daemon-v6.startup.log` inside `$XDG_RUNTIME_DIR/hagency-subagent/`, `/tmp/hagency-subagent-<uid>/`, or `%TEMP%\hagency-subagent-<user>\`). If plugins were edited in the repo without restaging, run `pnpm run stage:agy` and reinstall with `agy plugin install`. |

## Inspecting daemon diagnostics and resetting state

All daemon state is ephemeral and scoped to `DAEMON_PROTOCOL_VERSION` (`v6`). To inspect logs on Linux / WSL:

```sh
ls -la "${XDG_RUNTIME_DIR:-/tmp}/hagency-subagent"*
tail -n 100 "${XDG_RUNTIME_DIR:-/tmp}"/hagency-subagent*/daemon-v6.startup.log
```

The daemon automatically terminates after `daemonIdleTtlMs` (`10 min` default) once all sessions are closed.

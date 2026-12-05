# Troubleshooting

[Plugin guide](../README.md) | [Architecture](architecture.md) | [Configuration](configuration.md) | [MCP tools](mcp-tools.md) | [Drivers](drivers.md) | [Troubleshooting](troubleshooting.md)

## Common symptoms

| Symptom | Cause and resolution |
| --- | --- |
| `Legacy configuration file ".../subagents.json" detected` (`LegacyConfigHoldError`) | Configuration paths moved to `~/.config/hagency/harness-plugins.json` (global) and `<workspace>/.agents/config/hagency/harness-plugins.json` (workspace). Move or rename your existing `subagents.json` to the new path so restrictive permission ceilings and binary overrides carry forward explicitly. |
| `CONFIG_REVISION_CONFLICT` when saving global preferences in the panel | Another plugin panel or an external editor modified `harness-plugins.json` after the panel loaded. The panel automatically reloads the latest file state on conflict; review the updated values and re-apply your preference. |
| `auto-review` or `full-access` appears disabled in the panel | A lower `maxPermissionTier` ceiling is set in `~/.config/hagency/harness-plugins.json`, `${PLUGIN_DATA}/config.json`, or `<workspace>/.agents/config/hagency/harness-plugins.json`. Raise **Max Permission Ceiling (`maxPermissionTier`)** on the **Global Defaults** tab (or check plugin/workspace narrowing configs). |
| Model dropdown shows `0` models or `Authentication required` for an ACP target | The selected ACP CLI (for example `agy`) is not signed in on the target OS/WSL environment. Run the CLI interactively in a terminal to sign in (`agy`), or switch the **Target Harness** dropdown to another installed target (for example `opencode` or `dsh`). |
| MCP server fails to start in Linux / WSL Desktop (`node: not found`) | Desktop launchers often do not source `~/.nvm/nvm.sh`. Symlink Node into `~/.local/bin` (`ln -sf "$(command -v node)" ~/.local/bin/node`). |
| `SessionPool capacity reached (16 active sessions)` | `idle` and `requires_action` sessions hold capacity slots until closed or expired (`sessionIdleTtlMs`). Close finished sessions in the panel or via `close`, or raise `maxActiveSessions` in `~/.config/hagency/harness-plugins.json`. |
| `cannot switch to "<tier>" in-place` | Sessions with static launch isolation (`opencode`, `dsh`, `agy --dangerously-skip-permissions`) or native persistent grants (`allow_always` / `acceptForSession` / policy amendments) require closing and opening a fresh session. |
| `requires explicit option selection` on `respond` | Multi-option chooser prompts or requests offering only persistent/amendment choices reject generic `decision="approved"` (and batch `requestIds`). Pass `decision="selected"` with a single `requestId` and explicit `optionId`. |
| Transcript tab shows `Session transcript expired or evicted` | Closed transcripts in `RetainedTranscriptStore` (`transcripts-v7/`) are pruned after `24 h` or `64` closed sessions (`64 MiB` cap). |
| WSL does not pick up Windows `codex.exe` or `.codex` auth | Ensure `runtime` is `"auto"` or `"windows"`, verify `/mnt/c/Windows/System32/cmd.exe` runs, or set `"codex": { "commands": { "windows": "C:\\path\\to\\codex.exe" } }` in `~/.config/hagency/harness-plugins.json`. |
| `Daemon startup failed` or protocol mismatch | Inspect `daemon-v7.startup.log` inside `$XDG_RUNTIME_DIR/hagency-subagent/`, `/tmp/hagency-subagent-<uid>/`, or `%LOCALAPPDATA%\hagency\subagent-state\`. After local code edits, run `pnpm run stage:agy`, `agy plugin install`, and restart the MCP server in Antigravity. |

## Inspecting daemon diagnostics

All daemon IPC and crash-ledger state is scoped to `DAEMON_PROTOCOL_VERSION` (`v7`). On Linux / WSL:

```sh
ls -la "${XDG_RUNTIME_DIR:-/tmp}/hagency-subagent"*
tail -n 100 "${XDG_RUNTIME_DIR:-/tmp}"/hagency-subagent*/daemon-v7.startup.log
```

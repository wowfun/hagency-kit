# Troubleshooting

[Plugin guide](../README.md) | [Architecture](architecture.md) | [Configuration](configuration.md) | [MCP tools](mcp-tools.md) | [Drivers](drivers.md)

## Common symptoms

| Symptom | Cause and resolution |
| --- | --- |
| `Legacy configuration file ".../subagents.json" detected` (`LegacyConfigHoldError`) | Configuration paths moved to `~/.config/hagency/harness-plugins.json` (global) and `<workspace>/.agents/config/hagency/harness-plugins.json` (workspace). Move or rename your existing `subagents.json` to the new path so restrictive permission ceilings and binary overrides carry forward explicitly. |
| `CONFIG_REVISION_CONFLICT` when saving global preferences in the panel | Another plugin panel or an external editor modified `harness-plugins.json` after the panel loaded. The panel automatically reloads the latest file state on conflict; review the updated values and re-apply your preference. |
| `auto-review` or `full-access` appears disabled in the panel | A lower `maxPermissionTier` ceiling is set in `~/.config/hagency/harness-plugins.json`, `${PLUGIN_DATA}/config.json`, or `<workspace>/.agents/config/hagency/harness-plugins.json`. Raise **Max Permission Ceiling (`maxPermissionTier`)** on the **Global Defaults** tab (or check plugin/workspace narrowing configs). |
| Model dropdown shows `0` models or `Authentication required` for an ACP target | The selected ACP CLI (for example `agy`) is not signed in on the target OS/WSL environment. Run the CLI interactively in a terminal to sign in (`agy`), or switch the **Target Harness** dropdown to another installed target (for example `opencode` or `dsh`). |
| MCP server fails to start in Linux / WSL Desktop (`node: not found`) | Desktop launchers often do not source `~/.nvm/nvm.sh`. Symlink Node into `~/.local/bin` (`ln -sf "$(command -v node)" ~/.local/bin/node`). |
| `SessionPool capacity reached (16 active sessions)` | Persistent `idle` (`keepOpen: true`) and `requires_action` sessions hold capacity slots until closed or expired (`sessionIdleTtlMs`), whereas delivered ephemeral `idle` (`keepOpen: false`) sessions are automatically reclaimed when capacity is full. Close finished sessions in the panel or via `cancel(sessionId, scope="session")`, or raise `maxActiveSessions` in `~/.config/hagency/harness-plugins.json`. |
| `cannot switch to "<tier>" in-place` | Sessions with static launch isolation (`opencode`, `dsh`, `agy --dangerously-skip-permissions`) or native persistent grants (`allow_always` / `acceptForSession` / policy amendments) require closing (`cancel`) and opening a fresh session with `run`. |
| `requires explicit option selection` on `respond` | Multi-option chooser prompts or requests offering only persistent/amendment choices reject generic `decision="approved"` (and batch `requestIds`). Pass `decision="selected"` with a single `requestId` and explicit `optionId`. |
| Transcript tab shows `Session transcript expired or evicted` | Closed transcripts in `RetainedTranscriptStore` (`transcripts-v<v>/`; see [Configuration](configuration.md)) are pruned after `24 h` or `64` closed sessions (`64 MiB` cap); when `retainTranscripts` is `false`, disk artifacts are deleted on close and the in-memory delivery buffer is cleared `60 s` (`CLOSED_RETENTION_MS`) after MCP output delivery (or `sessionIdleTtlMs` if undelivered). |
| WSL does not pick up Windows `codex.exe` or `.codex` auth | Ensure `runtime` is `"auto"` or `"windows"`, verify `/mnt/c/Windows/System32/cmd.exe` runs, or set `"codex": { "commands": { "windows": "C:\\path\\to\\codex.exe" } }` in `~/.config/hagency/harness-plugins.json`. |
| `Daemon startup failed` or protocol mismatch | Inspect `daemon-v<v>.startup.log` inside `<stateDir>` (see [Configuration](configuration.md)). After local code edits, run `pnpm run stage:agy`, reinstall with `agy plugin install`, and refresh the MCP server in Antigravity. |
| `failed to spawn ...\Microsoft\WindowsApps\pwsh.exe: Access is denied (os error 5)` in Windows `opencode` | Concurrent `shell` calls against Microsoft Store MSIX PowerShell collide on `opencode-pty`'s `CREATE_SUSPENDED` startup window; see [Windows OpenCode concurrent `pwsh` `os error 5`](#windows-opencode-concurrent-pwsh-os-error-5) below. |

## Windows OpenCode concurrent `pwsh` `os error 5`

When `opencode` runs on Windows without an explicit `SHELL` override, `driver-acp` defaults to Windows Git Bash (`<GitRoot>\bin\bash.exe`) if installed. If you explicitly configure `opencode` to use PowerShell 7 (`pwsh.exe`) and PowerShell 7 was installed from the **Microsoft Store (MSIX package `Microsoft.PowerShell_8wekyb3d8bbwe`)**, single serial `shell` calls succeed, but **parallel `shell` calls in the same turn** fail on N-1 invocations with `os error 5` (`ERROR_ACCESS_DENIED`) or `0xC0070005`:

- **Root cause**: OpenCode's local process daemon (`opencode-pty`, `process-daemon/src/service/pipe/windows.rs`) spawns pipe children with `CreateProcessW(..., CREATE_SUSPENDED | EXTENDED_STARTUPINFO_PRESENT)` before assigning a Job Object and calling `ResumeThread`. While one suspended Store MSIX `pwsh.exe` instance is inside the Windows AppModel package-activation critical section (whether invoked via `%LOCALAPPDATA%\Microsoft\WindowsApps\pwsh.exe` `IO_REPARSE_TAG_APPEXECLINK` or directly via `C:\Program Files\WindowsApps\Microsoft.PowerShell_...\pwsh.exe`), concurrent `CreateProcessW` calls against the same MSIX package fail with `ERROR_ACCESS_DENIED`.
- **Ways to use `pwsh` reliably in `opencode` on Windows**:
  1. **Disable `opencode-pty` for `opencode` ACP sessions (no reinstall required)**: Set `"OPENCODE_PTY_BIN": "__disabled__"` alongside `"SHELL": "pwsh"` in `acp.targets.opencode.env` (`~/.config/hagency/harness-plugins.json`). OpenCode automatically falls back from `PersistentPty` to `CrossSpawnSpawner` (`spawned.runs`), which spawns `pwsh.exe` without `CREATE_SUSPENDED` contention and allows concurrent Store `pwsh` calls to succeed.
  2. **Install non-Store Win32 PowerShell 7**: Replace the Microsoft Store MSIX edition with the standard unpacked Win32 `.msi` / Scoop distribution (`C:\Program Files\PowerShell\7\pwsh.exe`), which has no MSIX AppModel activation lock under `opencode-pty`.
  3. **Upstream `opencode-pty` fix**: Serialize the microsecond `CreateProcessW(CREATE_SUSPENDED) -> AssignProcessToJobObject -> ResumeThread` window in `opencode-pty` when spawning `FILE_ATTRIBUTE_REPARSE_POINT` (`IO_REPARSE_TAG_APPEXECLINK`) executables.

## Inspecting daemon diagnostics

All daemon IPC and crash-ledger files are suffixed with `DAEMON_PROTOCOL_VERSION` (defined in [`packages/core/src/daemon/protocol.ts`](../packages/core/src/daemon/protocol.ts)). On Linux / WSL:

```sh
ls -la "${XDG_RUNTIME_DIR:-/tmp}/hagency-subagent"*
tail -n 100 "${XDG_RUNTIME_DIR:-/tmp}"/hagency-subagent*/daemon-v*.startup.log
```

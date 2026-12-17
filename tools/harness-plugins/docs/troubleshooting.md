# Troubleshooting

[Plugin guide](../README.md) | [Architecture](architecture.md) | [Configuration](configuration.md) | [MCP tools](mcp-tools.md) | [Drivers](drivers.md) | [Development](development.md)

## Common symptoms

| Symptom | Cause and resolution |
| --- | --- |
| Workspace, Agent, Mode, and Model pickers are locked (`readOnly`) | You are viewing a delegated **`subagent`** session (`.extra-agent` viewer or `Subagents` sidebar filter) or a read-only `viewToken` view. Delegated subagents lock workspace, agent, permission, and model choices to the delegating main agent (`intent="review"` permanently locks `"read-only"`). Open **Extra Harness** (left sidebar), **Extra Side Chat** (`+` -> Extra Side Chat), or `agx` / `side-extra` in a terminal for user-controlled chat. |
| Model picker shows `0` models or `Authentication required` | The selected extra CLI (e.g. `agy` or `codex`) is not signed in on the target OS/WSL environment. Sign in interactively in a terminal or switch the **Agent** dropdown to another installed agent (e.g. `dsh` or `opencode`). |
| `Context changed since preview (STALE_CONTEXT_SEED)` on first send | The source main chat or left-pane peer session changed or was removed after the context pill was previewed. Click refresh on the context pill or dismiss (`×`) it and resend; your draft text and attachments remain intact. |
| `UI_BOOT_INVALID: View boot nonce expired` | The panel tab has been kept open continuously beyond the 7-day HTML boot nonce window (routine `30 m` / `24 h` lease expiries and MCP server restarts reconnect silently in the background). Close and reopen the panel to mint a fresh boot nonce. |
| MCP server fails to start in Linux / WSL Desktop (`node: not found`) | Desktop launchers often skip `~/.nvm/nvm.sh`. Symlink Node into `~/.local/bin` (`ln -sf "$(command -v node)" ~/.local/bin/node`). |
| `SessionPool capacity reached (16 active sessions)` | Close finished sessions from the sidebar / Session Organizer (`Close`), via `cancel(sessionId, scope="session")`, or `/close` in `agx`, or raise `maxActiveSessions` in `~/.config/hagency/harness-plugins.json`. |
| `Attach to main chat` shows a `16 KiB` truncation notice | MCP Apps `ui/update-model-context` payloads are bounded to `16 KiB` UTF-8 so attaching a long Side Chat excerpt never overflows the main conversation window. |
| WSL does not pick up Windows `codex.exe` or `.codex` auth | Ensure `runtime` is `"auto"` or `"windows"`, verify `/mnt/c/Windows/System32/cmd.exe` runs, or set `"codex": { "commands": { "windows": "C:\\path\\to\\codex.exe" } }` in `~/.config/hagency/harness-plugins.json`. |
| `failed to spawn ...\Microsoft\WindowsApps\pwsh.exe: Access is denied (os error 5)` in Windows `opencode` | Microsoft Store MSIX PowerShell collides under `opencode-pty` concurrent `CREATE_SUSPENDED` spawns; set `"OPENCODE_PTY_BIN": "__disabled__"` in `acp.targets.opencode.env` or install non-Store Win32 PowerShell 7. |

## Inspecting daemon diagnostics

On Linux / WSL:

```sh
ls -la "${XDG_RUNTIME_DIR:-/tmp}/hagency-extra-harness"*
tail -n 100 "${XDG_RUNTIME_DIR:-/tmp}"/hagency-extra-harness*/daemon-v1.startup.log
```

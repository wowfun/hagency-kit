# Troubleshooting

[Plugin guide](../README.md) | [Architecture](architecture.md) | [Configuration](configuration.md) | [MCP tools](mcp-tools.md) | [Drivers](drivers.md) | [Development](development.md)

## Common symptoms

| Symptom | Cause and resolution |
| --- | --- |
| Codex shows only seven model tools | The client did not negotiate MCP Apps. Text delegation and the independent terminal still work. Check the [Desktop installation and sidebar settings](../plugins/codex-extra-harness/README.md) for the separate workbench entry. |
| Main chat context missing in Codex | Check hook trust, the current workspace and the local rollout. A missing thread ID, inaccessible or mismatched transcript, or different draft directory leaves the draft empty. See the [Codex installation guide](../plugins/codex-extra-harness/README.md). |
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

Check the [daemon runtime directory](configuration.md#persistence-and-runtime-directories) for the startup log. On Linux or WSL, inspect the configured runtime path and the fallback locations.

```sh
for dir in "${XDG_RUNTIME_DIR:-/run/user/$(id -u)}/hagency-extra-harness" "/tmp/hagency-extra-harness-$(id -u)"; do
  if [ -f "$dir/daemon-v2.startup.log" ]; then tail -n 100 "$dir/daemon-v2.startup.log"; fi
done
```

On Windows, use PowerShell.

```powershell
$dir = if ($env:XDG_RUNTIME_DIR) {
    Join-Path $env:XDG_RUNTIME_DIR 'hagency-extra-harness'
} else {
    Join-Path $env:TEMP ('hagency-extra-harness-' + ($env:USERNAME -replace '[^a-zA-Z0-9_-]', '_'))
}
Get-Content -Tail 100 (Join-Path $dir 'daemon-v2.startup.log')
```

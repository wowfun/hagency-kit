# SFTP file sync

[CLI guide](../../README.md) | [Offline sync bundles](sync-bundles.md) | [Troubleshooting](../troubleshooting.md)

`hgc file init`, `push`, `pull`, and `sync` initialize VSCode-SFTP configurations and synchronize project trees over SSH/SFTP using a single SFTP connection and sequential transfers.

> Online transfers (`push`, `pull`, `sync`) require the `sftp` extra (`paramiko`): install `'hagency-cli[all]'` (from a checkout: `uv tool install -e 'tools/hagency-cli[all]'`). `file init` works on a base install.

## Initializing `.vscode/sftp.json` (`file init`)

```sh
hgc file init --root /path/to/project --dry-run
hgc file init --root /path/to/project
hgc file init --root /path/to/project --force
```

Creates a starter `.vscode/sftp.json` without connecting to a server or embedding passwords or private keys. Refuses to replace an existing config unless `--force` is passed.

## Config mode vs temporary endpoint mode

| Mode | Invocation | Configuration and options |
| --- | --- | --- |
| Config mode | Omit `REMOTE` (`hgc file push`) | Reads `.vscode/sftp.json` under `--root` (or current directory) using the same `context` -> `remotePath` mapping as VSCode-SFTP, plus `ignore`, `ignoreFile`, `remoteTimeOffsetInHours`, `filePerm`, `dirPerm`, and `useTempFile`/`openSsh`. Supports `--profile` (`NAME`, `CONFIG:PROFILE`, or `CONFIG:` for the base config without `defaultProfile`); single configs and `defaultProfile` resolve automatically, and ambiguous short names fail. |
| Temporary endpoint | Supply `REMOTE` (`[user@]host:path`) | Bypasses `.vscode/sftp.json` completely (even when malformed), using `--root` (or current directory) as local root with safe non-deleting defaults. Requires a non-empty remote path (`host:.` for remote home, `host:~/path`, SSH aliases, `user@host`, IPv6 brackets, Windows drives). Mutually exclusive with `--profile, -p`; accepts `--port, -P`, `--identity, -i`, repeatable `--exclude, -e`, `--skip-create`, `--ignore-existing`, and (on `push`/`pull` only) `--delete` and `--update, -u`. |

```sh
# Config mode
hgc file push --dry-run
hgc file push --git-changed
hgc file pull -p staging
hgc file sync

# Temporary endpoint mode
hgc file push dev@server:/srv/project -r ./project --dry-run
hgc file pull server:~/Projects/ws --root ./restore
hgc file sync server:C:/Projects/ws --exclude '*.tmp'
hgc file push '[2001:db8::1]:/srv/project' -P 2222 -i ~/.ssh/id_ed25519
```

## Direction, comparison, and detection limits

| Command | Direction | Conflict winner | Allowed sync modifiers |
| --- | --- | --- | --- |
| `file push` | Local -> Remote | Local | `delete`, `update`, `skipCreate`, `ignoreExisting`, `--git-changed` |
| `file pull` | Remote -> Local | Remote | `delete`, `update`, `skipCreate`, `ignoreExisting` |
| `file sync` | Bidirectional | Precisely newer mtime (local wins exact ties) | `skipCreate`, `ignoreExisting` (`delete` and `update` are rejected) |

- **Candidate detection**: One-way transfers copy missing entries and flag shared files whose whole-second mtime or byte size differs. Destination-only paths remain untouched unless `syncOption.delete = true` or `--delete` is enabled — preview deletion plans with `--dry-run` first.
- **CRLF-aware content comparison**: Before overwriting a shared regular file, if sizes allow CRLF/LF equivalence, `hgc` reads both files (including during `--dry-run`) and skips the transfer when bytes match or when text (files without NUL bytes) differs only in `CRLF` vs `LF` line endings (a lone `CR` remains significant). Transferred bytes are never rewritten.
- **Detection limit and action counts**: Same-size edits within the same whole-second mtime window can be missed (including with `--git-changed`, which filters candidate paths without forcing content hashing), and there is currently no checksum/force flag. Reported completion counts describe **planned actions**, not modified files (deleting an already-absent path or a non-empty protected directory may leave the filesystem unchanged).
- **Symlinks and permissions**: Symlink targets (including absolute and dangling links) are transferred without traversing the links. Sync skips Windows junctions and other redirecting reparse points. A directory replacement is rejected if its destination contains excluded entries. Temporary transfers finish staging before replacing the destination. Configured `filePerm` and `dirPerm` apply when creating or uploading remote entries; existing remote directory permissions are not reconciled.

## Git-filtered uploads (`file push --git-changed`)

Restricts an upload to staged, unstaged, untracked, deleted, and renamed paths inside the local `context` or temporary root (excluding Git-ignored paths; removing the old path of a rename still requires `delete` / `--delete`):

- The Git path set **only narrows the normal sync plan**, so ignore rules and sync options remain authoritative.
- Unrelated subdirectories are skipped during scanning; if no Git changes exist, `push` returns without connecting to SFTP (once the `sftp` extra check passes).
- Ordinary sync never invokes Git; when `--git-changed` is requested, missing Git, a non-repository root, or a Git failure (120-second timeout per Git command) aborts before connecting.

## Security, authentication, and SSH precedence

- **Protected metadata**: `.git` files/directories (including worktree and submodule Git metadata) and `.vscode/sftp.json` at every depth and case variant are unconditionally excluded on both sides; user `!` negation rules cannot re-include them.
- **Authentication**: Config mode supports password, private key, SSH agent (bound per connection without mutating `SSH_AUTH_SOCK`; Pageant/OpenSSH on Windows), and `~/.ssh/config`. Temporary mode has no password option (preload encrypted keys into the agent); explicit endpoint `user@`, `--port`, and `--identity` override `~/.ssh/config` (`HostName`, `User`, `Port`, `IdentityFile`, `ProxyCommand`), with port `22` and the current system user as final fallbacks. Remote host keys must already be trusted in `known_hosts`.

## Remote WSL over SFTP

A Windows OpenSSH alias whose `RemoteCommand` starts WSL still connects to the Windows host's SFTP subsystem, because OpenSSH runs SFTP as a separate subsystem and `hgc` does not interpret `RemoteCommand` or `RequestTTY`. To sync a WSL filesystem remotely, run standard `sshd` inside the WSL distribution on a reachable address or forwarded port and define a dedicated SSH alias ([Microsoft OpenSSH Server configuration](https://learn.microsoft.com/en-us/windows-server/administration/openssh/openssh-server-configuration)):

```sshconfig
Host win-wsl
  HostName windows-host
  User <wsl-linux-user>
  Port 2222
```

```sh
hgc file push win-wsl:/home/<wsl-linux-user>/Projects/ws --dry-run
hgc file pull win-wsl:~/Projects/ws -r ./restore
```

Do **not** add `RemoteCommand` or `RequestTTY` to this alias (`hgc` does not install WSL `sshd`, configure Windows networking, or edit SSH config). On native Windows, a UNC path such as `\\wsl.localhost\DISTRO\home\...` can be passed as a local `--root`, though it uses cross-filesystem I/O rather than remote SFTP and may incur a performance cost ([Microsoft WSL filesystem guidance](https://learn.microsoft.com/en-us/windows/wsl/filesystems)).

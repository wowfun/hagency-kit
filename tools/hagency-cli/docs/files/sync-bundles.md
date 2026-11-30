# Offline sync bundles

[CLI guide](../../README.md) | [SFTP file sync](sftp-sync.md) | [Troubleshooting](../troubleshooting.md)

`hgc file pack` and `file apply` transfer project snapshots or Git change sets via verifiable offline ZIP archives when SSH/SFTP or direct network access is unavailable. Neither command requires the `sftp` extra.

```sh
hgc file pack --root /path/to/source
hgc file pack -r /path/to/source -o release.zip --force
hgc file pack -r /path/to/source --git-changed --exclude '*.tmp'
hgc file apply release.zip --root /path/to/destination --dry-run
hgc file apply release.zip -r /path/to/destination --delete
```

## Packing archives (`file pack`)

- **Output**: Defaults to `./hgc-sync.zip` in the invocation directory, published from a completed same-directory temporary file. A concurrent writer creating the same output is respected unless `--force` is supplied. Existing output files require `--force`. `--dry-run` scans and hashes selected files without creating a ZIP.
- **Ignore configuration**: When `.vscode/sftp.json` is present in `--root` (or current directory), `pack` reuses only `context`, profile selection (`--profile`), `ignore`, and `ignoreFile` — never reading or recording host/auth fields. Invalid JSON or ambiguous profile selection is an error unless `--no-config` (mutually exclusive with `--profile`) is passed to ignore `.vscode/sftp.json`. Absence of `.vscode/sftp.json` runs in plain-directory mode.
- **Full snapshot vs `--git-changed` patch**:
  - Default mode packs a full snapshot of non-ignored files; Git is not needed for full packs or ordinary directories.
  - `--git-changed` packs only staged, unstaged, untracked, deleted, and renamed paths (recording old rename paths and deletions as explicit deletion markers) and skips unrelated subdirectories during scanning on both `pack` and `apply`. If the worktree is clean or all changes are filtered out, no archive is written.
- **Exclusions and symlinks**: `.git` metadata, all `.vscode/sftp.json` files, the output ZIP itself, config ignores, and repeatable `--exclude` patterns are always excluded (user `!` negation rules cannot override `.git` or `.vscode/sftp.json` metadata protection). Symlinks are never followed or packed; skipped symlinks are recorded in the manifest and reported as warnings while `pack` succeeds.

## Archive format and limits

Each bundle ZIP stores a versioned `manifest.json` alongside raw file payloads under `payload/`:

- **Manifest cap**: Uncompressed `manifest.json` is capped at **16 MiB** during both `pack` (including `--dry-run`) and `apply`; total payload size is uncapped.
- **Recorded metadata**: Relative portable paths, entry kind, byte size, nanosecond mtime, POSIX mode, SHA-256 digest, effective ignore rules, deletion markers, and skipped links, including Windows junctions. Hostnames, credentials, and absolute local paths are never stored.
- **Integrity vs authenticity**: SHA-256 digests guard against accidental corruption; bundles are not signed, authenticated, or encrypted.

## Verifying and applying archives (`file apply`)

`file apply` validates the **entire** archive before creating the destination directory or writing any file:

1. Rejects oversized or unsupported manifests, path traversal, duplicate or case/platform-colliding entries, and any entry or deletion marker targeting `.git` metadata, `.vscode/sftp.json` (any depth or case variant), or manifest-excluded paths.
2. Verifies every payload's exact byte size and SHA-256 digest.

### Write and conflict semantics

- Bundle files win shared-path conflicts by default, skipping writes when raw bytes match or when non-NUL text differs only in `CRLF` vs `LF` line endings; transferred bytes are never rewritten.
- `--skip-create`, `--ignore-existing`, and `-u` / `--update` match one-way SFTP sync semantics.
- **`--delete` scope**:
  - On a **full snapshot** bundle: deletes destination-only, non-ignored paths.
  - On a **`--git-changed` patch** bundle: deletes **only** paths listed in the bundle's explicit deletion markers (never mirroring the full tree).
- File replacements are atomic, deletions execute last, new POSIX files restore recorded permissions (Windows does not force POSIX permissions), overwritten files keep existing destination permissions, and mtimes are restored where supported.

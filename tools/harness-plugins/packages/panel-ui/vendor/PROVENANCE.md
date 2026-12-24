# pretty-aui source provenance

The `pretty-aui`, `@pretty-aui/core` and `@pretty-aui/session` archives at `0.3.0-rc.1` match a build of the following local `pretty-aui` snapshot. The [workspace lockfile](../../../pnpm-lock.yaml) pins the exact tarball bytes by SHA-512.

| Source | Git object |
| --- | --- |
| Upstream base commit | `76ff106506aeebf35433d8975d8277df1fbfd87b` |
| Full source tree, including uncommitted tracked changes | `eccddbce0265835db6bcd2d4360020cfb217862f` |

The base commit alone lacks the local changes. The tree ID identifies the source snapshot for comparison with `git rev-parse HEAD^{tree}` once committed. It does not imply that the snapshot is available from a remote.

To verify the archives from that snapshot, use Node.js 26.14.0 and pnpm 10.34.0 on Linux. Run `pnpm install --frozen-lockfile` and `pnpm build` in the upstream root, then run `pnpm pack` in each of `packages/cli`, `packages/core` and `packages/session`. Compare the resulting archives byte for byte with this directory and update the source identifiers when replacing them.

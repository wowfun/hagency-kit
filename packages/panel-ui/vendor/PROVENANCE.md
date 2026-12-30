# pretty-aui source provenance

The `pretty-aui`, `@pretty-aui/core` and `@pretty-aui/session` archives at `0.3.0-rc.1` match a build of the following local `pretty-aui` snapshot. The [workspace lockfile](../../../pnpm-lock.yaml) pins the exact tarball bytes by SHA-512.

| Source | Git object |
| --- | --- |
| Upstream base commit | `2d7e246a0f1816b2c38dc4dc437879b8dba72913` |
| Full source tree, including uncommitted tracked changes | `8a7eca82c1f3252529e4f1cc4ab28ebbbce0bdb4` |

| Archive | SHA-256 | Scope vs base commit |
| --- | --- | --- |
| `pretty-aui-0.3.0-rc.1-r2.tgz` | `b0c658b7c18cc40e911462cd6a4ad3d21e82dfeb30a6885cfabc5125b2ef00f6` | Inline file navigator search-bar reload button, expanded-tree refresh pruning, ShadowRoot overlay resolution, and folder text-search updates |
| `pretty-aui-core-0.3.0-rc.1-r2.tgz` | `266633115095485cf5c7a8ca657a648717bee29ddee7d56dd1f46b8b6ae1cdfb` | ShadowRoot-aware overlay, focus, and portal theme helpers |
| `pretty-aui-session-0.3.0-rc.1-r2.tgz` | `37547dff532059b3b6ff65544b51a274b5e0a941af00af1e0819293ec77638db` | Lockstep repack matching the snapshot tree |

When replacing any archive, bump its version or filename suffix so pnpm's path+version virtual store never reuses cached bytes, and update both this table and `pnpm-lock.yaml`.

The base commit alone lacks the local changes. The tree ID identifies the source snapshot for comparison with `git rev-parse HEAD^{tree}` once committed. It does not imply that the snapshot is available from a remote.

To verify the archives from that snapshot, use Node.js 26.14.0 and pnpm 10.34.0 on Linux. Run `pnpm install --frozen-lockfile` and `pnpm build` in the upstream root, then run `pnpm pack` in each of `packages/cli`, `packages/core` and `packages/session`. Compare the resulting archives byte for byte with this directory and update the source identifiers when replacing them.

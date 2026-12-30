# Extra Harness for DeepSeek Harness

Build from a local checkout before installing. Runtime and client files under `scripts/` are generated and excluded from Git. Use Node.js 22.12+ or 20.19.x and pnpm.

```sh
# From the hagency-kit repository root
pnpm install --frozen-lockfile
pnpm run stage:dsh
pnpm run validate:dsh
```

In DeepSeek Harness (DSH 0.3.0-rc.4 or the matching `^0.3.0-rc.4` range), open **Plugins** and add this directory as a local bundle, then enable it. The plugin adds:

- **Extra Harness** in the DSH sidebar: the shared Extra Harness workbench for extra-agent sessions, files, and settings.
- **Extra Side Chat** from a conversation's header or the DSH right-sidebar Start guide: a side chat tab. It starts with a removable snapshot of the current DSH chat and opens in that session's workspace.
- **Extra Files** from the DSH right-sidebar Start guide: the shared Extra Harness workbench opened on its Files view for the current DSH session workspace.
- Native DSH tools `extra_run`, `extra_send`, `extra_steer`, `extra_wait`, `extra_inspect`, and `extra_cancel`, plus the `extra-agents` skill.

Extra Files uses only the current DSH session workspace. If the session has no workspace directory, its tab shows the no-workspace message instead of substituting a process default.

The DSH Agent can delegate only `subagent` sessions it owns. It cannot answer extra-agent approval prompts or change extra-agent permissions; the user does that in the Extra Harness interface. DSH's session permission settings cap the extra agent and its workspace comes from the calling DSH session.

Extra agents run as separate processes outside the DSH sandbox. Their own permission tiers and the user's Extra Harness approvals remain the exact containment boundary. The Extra Harness settings, session history, and daemon are shared with the other Extra Harness plugin hosts. The DSH UI is available only to the local DSH owner; remote DSH peers cannot open its host route.

For zero-context terminal chat without the browser UI, run the staged plugin's `scripts/side-entry.mjs` with Node. It uses the same daemon, global settings, and `$DSH_HOME/extra-harness/` host data directory; pass `--data-dir` to override that directory.

In this version, Extra tool calls use DSH's standard tool rows and the Extra Harness page is where delegated sessions and transcripts are inspected. Attaching an Extra Side Chat back into a DSH conversation is not available.

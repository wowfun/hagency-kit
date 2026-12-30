# Extra Harness for Codex

Build and validate the plugin from a local checkout using Node.js 22.12+ or 20.19.x and pnpm. The runtime is staged locally and excluded from Git.

```sh
# From the hagency-kit repository root
pnpm install --frozen-lockfile
pnpm run stage:codex
pnpm run validate:codex
```

The staged plugin is in `tools/harness-plugins/plugins/codex-extra-harness`. After installing it through your Codex plugin manager, start a new thread. Review the bundled hooks in Codex and trust them to enable automatic workspace and main-chat context detection and cancellation on interruption. Delegation also works without hooks.

In a Desktop conversation, choose **Show tabs → New tab → More tools and shortcut options**. Pin **Extra Side Chat** and **Extra Files** to open them directly from the new tab page. These tabs follow the conversation's project environment, including WSL. A new side chat can use a removable preview of the verified thread context.

For the [sidebar app](https://developers.openai.com/plugins/build/extensions#sidebar-apps), install the plugin on the Desktop **Local** host. On Windows, install it in WSL as well for WSL projects. Windows and WSL have separate user profiles and session stores. Choose **More → Customize sidebar → Extra Harness** to pin the independent workbench.

On Windows, choose **Windows Local** or **WSL** above **Settings** in the sidebar workbench. Each environment uses its own agents, files and sessions. See [environment setup](../../docs/configuration.md#codex-installation).

In the Codex composer, type `$extra` to select the **Extra Agents** skill (`extra-agents`) or `@extra` to mention the **Extra Harness** plugin. Ask it to open the workbench in the current chat to start with that chat’s context.

Ask Codex to list extra agents or delegate a read-only review. On a desktop host that negotiates MCP Apps, ask it to open Extra Harness, its files, or a delegated transcript. The workbench shares user sessions and global settings with Antigravity. New drafts in the verified thread workspace carry a removable **Main chat context** pill. Remove it before sending to start with no main-thread context. The companion pane prefers the left chat when available.

For an independent terminal session, run `node tools/harness-plugins/plugins/codex-extra-harness/scripts/side-entry.mjs` from the repo root. Add `--install-bin` to install the shared `agx` and `side-extra` commands. See [configuration](../../docs/configuration.md) and [tool behavior](../../docs/mcp-tools.md).

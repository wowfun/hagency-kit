---
name: extra-agents
description: Use when the user requests delegation to an extra coding agent, an independent review via Extra Harness, or the Extra Harness workbench, files or transcript viewer.
---

# Extra Harness for Codex

Use the `hagency_extra` MCP tools directly. Follow the [shared delegation instructions](../../scripts/delegation.md) for task and review calls.

- Use absolute workspace paths. Pass `promptFile` only inside the requested workspace or explicitly allowed additional directories.
- While the task is running, call `wait` with the returned session and turn IDs. Continue until settled or action is required. For long answers, page through `inspect`. Do not rely on a background wake.
- When the user requests the workbench or side chat, call `open_workbench` with the current `cwd`. To show files, also set `initialView` to `"files"`. Open a delegated transcript with `view_transcript` and its `sessionId`.
- If these UI tools are absent, use text delegation and inspection. For a private chat, tell the user how to run `side-extra` in their own terminal. Keep private conversations out of the main chat.

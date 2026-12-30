export const EXTRA_AGENTS_SKILL = {
  name: 'extra-agents',
  description:
    'Delegate coding, research, and read-only review tasks to extra coding agents (Codex, other ACP targets, or another DSH profile) and manage those sessions.',
  whenToUse:
    'Use when the user asks for work to run with another agent or model, a parallel second opinion, an isolated implementation or review, or asks about available extra agents.',
  source: 'bundled',
  content: `# Extra Harness delegation

Use the Extra Harness tools directly. Do not create a wrapper subagent or write an MCP configuration for them.

- \`extra_inspect\` with \`action: "agents"\` discovers the extra agents available in this workspace. Omit the agent to use the configured defaults.
- \`extra_run\` opens an extra subagent session and starts a task. The host chooses the workspace from this DSH session, caps permissions from the DSH session and Extra Harness settings, and keeps the session owned by this DSH conversation.
- Use \`intent: "review"\` for read-only review work. The session stays read-only across later turns. Use \`intent: "task"\` for implementation.
- \`extra_run\` and \`extra_send\` return promptly; use \`extra_wait\` to wait for settlement or user action. Start independent tasks with \`waitMs: 0\` and wait for each session separately.
- Use \`extra_steer\` for mid-turn guidance and \`extra_cancel\` to stop a turn or close a session.
- When a snapshot reports \`requires_action\`, a user decision is pending. You cannot approve or answer for the user. Tell the user to open **Extra Harness** and answer the pending request, then wait again.
- Use \`extra_inspect\` with \`action: "output"\` to read large outputs in pages.

Extra agents run as separate processes outside DSH's sandbox. The plugin caps their requested permissions and approval mode, but it does not change the extra agent's own sandbox guarantees.`,
} as const;

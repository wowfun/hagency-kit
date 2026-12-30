# Delegation

Use `inspect({ "action": "agents", "cwd": "/absolute/workspace" })` to discover targets. Let configured agent, model, effort and runtime defaults apply unless the user requests a specific choice.

For a read-only review, call `run`:

```json
{
  "cwd": "/absolute/workspace",
  "label": "Review config design",
  "intent": "review",
  "prompt": "Review the changes against these criteria...",
  "promptFile": "/absolute/workspace/plan.md"
}
```

`promptFile` is optional. Review sessions stay read-only across follow-ups and restarts. Use `intent: "task"` for implementation. Request `keepOpen: true` when planning further `send` turns. Switch agents or models on `send` when needed. Use `steer` for mid-turn input and `cancel` to stop a turn or close a session.

For parallel tasks, start each with `waitMs: 0`, then `wait` for each session. When action is required, inspect the request and obtain the user's decision before calling `respond`. Page truncated results with `inspect({ "action": "output", "sessionId": "...", "turnId": "...", "offset": 0 })`.

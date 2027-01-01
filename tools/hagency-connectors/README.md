# @hagency/connectors (`hgcn`)

Hermetic multi-source information connectors, ACP fixed-task bilingual summarization, and atomic Git content-tree publisher powered by `@hagency/harness-core` and `@hagency/driver-acp`.

## Requirements

- Node.js `>=24.0.0` (uses built-in `node:sqlite`)
- An ACP-compatible coding agent backend (`opencode` v2 or `@deepseek-ai/dsh`) for paid/free summarization and relation analysis
- Optional: Ruby + Bundler when validating or building `jekyll` format publication targets locally

## Quick Start & Daily Workflow

```bash
# 1. Install and initialize an instance
pnpm add -g @hagency/connectors
hgcn setup --timezone Asia/Shanghai
hgcn doctor --text

# 2. Inspect channels and manage subscriptions
hgcn channels
hgcn subscriptions list
hgcn subscriptions add rss example --url https://example.com/feed.xml

# 3. Collect and summarize a specific source & date window in the background
hgcn sync --source hackernews --day 2026-12-30 --detach
hgcn status --latest --wait-seconds 10 --text

# 4. Search or read stored evidence locally (lock-free)
hgcn items search "sqlite"
hgcn items read hackernews 42000000

# 5. Export accepted bilingual summaries and publish to a Git target
hgcn targets add main --repository https://github.com/you/content-repo.git --format jekyll --prefix content
hgcn export --target main
hgcn publish --target main --dry-run
hgcn publish --target main

# 6. Routine backup (manual restore) and retention maintenance
hgcn backup
hgcn instance cleanup --dry-run
```

## Output Envelope & Exit Codes

Every operational command emits a single JSON envelope (`schemaVersion: 1`) on `stdout` (pass `--text` for 2-space pretty-printed JSON; pass `hgcn help --json` for the machine-readable command contract). Diagnostics and run logs stream to `stderr` and `<dataDir>/state/runs/<runId>.log`.

| Exit Code | State | Meaning |
| --- | --- | --- |
| `0` | `completed` / `queued` / `running` | Operation succeeded or detached worker queued |
| `1` | `failed` | Unexpected runtime, transport, or validation failure |
| `2` | `BAD_INPUT` / `CONFIG_INVALID` | Invalid CLI flags, configuration, or unsafe path |
| `3` | `partial` | Some sources or batches succeeded while others failed |
| `4` | `deferred` | Blocked on model call budget or provider quota (`retryAt` populated) |
| `5` | `BUSY` | Another `hgcn` runner holds the instance lock |
| `130` | `interrupted` | Cancelled or worker terminated unexpectedly |

## Storage Layout & Security Boundaries

- Default user configuration: `~/.config/hagency/connectors/connectors.jsonc`
- Default instance data & SQLite DB: `~/.local/share/hagency/connectors/connectors.sqlite`
- Default maintained topic registry: `~/.local/share/hagency/connectors/topics.json`
- Bundled operator skill: `hgcn skill install <DIR>`
- **SSRF & DNS pinning**: All source and article fetches validate public IPv4/global-unicast IPv6 destinations on every redirect hop and pin sockets to the verified IP.
- **Hermetic model tasks**: Summarization, transcript reduction, and relation tasks run in isolated workspaces with tool guards restricting the model strictly to `hgcn_input` and `hgcn_result`.

## License

MIT

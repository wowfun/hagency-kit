# Local model proxy

[CLI guide](../../README.md) | [Configuration](../configuration.md) | [Architecture](../architecture.md)

`hgc service model-proxy` runs a loopback-only HTTP proxy exposing OpenAI Responses (`POST /responses`), Chat Completions (`POST /chat/completions`), and `GET /models` for every configured upstream provider.

> `start` and `restart` require the `model-proxy` extra (`aiohttp`, `multidict`): install `'hagency-cli[all]'` (from a checkout: `uv tool install -e 'tools/hagency-cli[all]'`). `stop` and public hook types work on a base install.

## Configuration (`model-proxy.toml`)

The first `model-proxy.toml` must declare `version = 1`. Later files may omit `version`; any declared version must be supported. Later layers override `debug`, `default_provider` and whole same-name provider tables. Pass `-P NAME` for a profile or repeat `--config FILE` to supply an explicit ordered chain. To stop a worker after mounts or files have changed, use the ordered files from its `state.json`, even if a file no longer exists. Then start with the new configuration. Each provider uses its declaring directory's `hooks/`:

```toml
version = 1
debug = false
default_provider = "openai"

[providers.openai]
adapter = "openai"
api_key = { env = "OPENAI_API_KEY" }

[providers.corp]
adapter = "openai_compatible"
base_url = "https://llm.corp.example/openai/v1"
hook = "corp.py"
forward_credential_headers = ["x-client-session"]

[providers.corp.headers]
"X-Tenant" = { env = "CORP_TENANT" }
```

- **Environment resolution and `init.env`**: `{ env = "VAR" }` values resolve from the declaring anchor's `.env`, then the config directory's `.env` and then the process environment, with the process environment taking precedence. The same merged, read-only mapping is passed to trusted Hooks as `init.env` so provider authentication can read workspace credentials without loading `.env` files itself. Keep `.env` out of version control.
- **Built-in and custom adapters**: `openai` supplies `openai_responses` and `https://api.openai.com/v1`; `openai_compatible` defaults to `openai_chat_completions` and requires `base_url` (override `protocol` per provider when needed). Custom adapters can be registered via `ProviderRegistry` (`hagency_cli.plugins` entry points) or added as modules under [`model_proxy/providers`](../../src/hagency_cli/model_proxy/providers/README.md).

## Service lifecycle (`start`, `stop`, `restart`)

```sh
hgc service model-proxy start -r <workspace>
hgc service model-proxy start -c ./model-proxy.toml --host 127.0.0.1 -p 8765 --debug
hgc service model-proxy restart -r <workspace>
hgc service model-proxy stop -r <workspace>
```

- **Loopback and detached execution**: `--host` (default `127.0.0.1`) must be a loopback IPv4 or IPv6 address. Linux spawns a detached session; Windows spawns a detached, windowless process group.
- **Lifecycle semantics**: Use the same ordered sequence of resolved config paths and `XDG_STATE_HOME` across `start`, `stop`, and `restart`. `start` and `restart` return after the worker binds its port, writes verified state (`pid`, process creation identity, startup nonce), and prints the exact `service.log` path (plus debug state/path). Starting an already running worker fails; stopping an already stopped worker exits `0`. `restart` resets listener defaults to `127.0.0.1:8765` unless custom `--host`, `--port`, or `--debug` flags are repeated; if startup fails during `restart`, the old worker remains stopped.
- **State, rotation, and access logs**: The ordered path sequence determines the config hash. State is stored under `$XDG_STATE_HOME/hagency/model-proxy/<config-hash>/` (`state.json`, `control.lock`, `service.log`, and `debug/`). The built-in worker rotates `service.log` during operation at 10 MiB with three backups. A failed launch may leave `startup.log` with diagnostics from before the service logger was ready. Access records in `service.log` log method, credential-redacted path/query, status, and elapsed seconds whether debug tracing is enabled or disabled.

## Routing, protocol conversion, and credential isolation

```text
http://127.0.0.1:8765/v1
http://127.0.0.1:8765/openai/v1
http://127.0.0.1:8765/corp/v1
```

- **URL-only routing**: Bare `/v1` uses `default_provider`; `/<provider>/v1` selects `providers.<provider>`. Provider selection never inspects `model`, which is forwarded unchanged.
- **Protocol bridging and `/models`**: Matching upstream protocols use a raw entity path; cross-protocol calls (`Responses <-> Chat Completions`, including streaming SSE) use the built-in bridge. `GET /models` proxies the adapter's model-list endpoint through the same `prepare_request`, `authenticate`, and `process_response` hook stages (unless overridden by `fetch_models`), and additional native sub-routes under the provider's protocol family pass through without cross-protocol emulation.
- **Credential stripping**: Downstream credential headers (`Authorization`, `Cookie`, `x-api-key`, `api-key`, etc.) and hop-by-hop headers are stripped by default unless listed in `forward_credential_headers`.

## Provider hooks (`<config-dir>/hooks/*.py`)

A hook file named by `hook = "corp.py"` lives under `<config-dir>/hooks/` and exports a `Hook` class accepting `HookInit`. Startup validates the path, instantiates `Hook(init)`, and verifies `async def` method signatures before listening (fail-closed on load or contract errors; hooks are not hot-reloaded — run `restart` after changes). Keep deployment secrets in environment-backed configuration and keep model routing out of provider adapters.

```python
from hagency_cli.model_proxy import AuthPatch, HeaderPatch


class Hook:
    def __init__(self, init):
        self.token = init.env["CORP_TOKEN"]

    async def authenticate(self, ctx, request):
        return AuthPatch(
            headers=HeaderPatch(set=(("X-Corp-Token", self.token),))
        )
```

| Optional `async def` method | Purpose and constraints |
| --- | --- |
| `prepare_request(ctx, request)` | Inspect or patch provider-native JSON body, headers, or query parameters before authentication; raise `HookReject` for controlled status/error responses. |
| `authenticate(ctx, final_request)` | Inspect final serialized request bytes and return `AuthPatch` (header and query patches only). |
| `process_response(ctx, response)` | Inspect/patch upstream status, headers, JSON body, or return an `sse_mapper`. Defining this method buffers non-SSE responses and **enforces a 64 MiB limit (returning HTTP `502` `upstream_response_too_large` when exceeded)**; omit this method when response inspection is unnecessary. |
| `fetch_models(ctx)` | Return `list[str]` model IDs when the upstream has no standard model-list endpoint (synthesized OpenAI records set `created = 0` as a stable unknown timestamp). |

Each runtime hook call is bounded by `hook_timeout_seconds` (default `10.0`s, returning HTTP `504` on timeout), and `init.logger` (`SafeHookLogger`) restricts logged keys and control characters.

## Debug traces (`--debug` / `debug = true`)

Enable full HTTP tracing for a single worker run with `start --debug` / `restart --debug` (which does not modify TOML or carry over to future restarts), or persistently by setting `debug = true` at the top level of `model-proxy.toml` **before any `[providers.*]` tables**. To disable tracing, set `debug = false` (or remove it) and restart without `--debug`; disabled debug mode creates no debug files.

- **Files and live rotation**: Writes UTF-8 JSONL files under `<state-dir>/debug/`: `provider-<name-prefix>-<hash>.jsonl` per provider (the hash distinguishes names on case-insensitive filesystems) and `unrouted.jsonl` for unknown providers or unmatched routes. Debug files also rotate during operation at 10 MiB with three backups (`.1` is newest); bodies are never truncated, so a large or long-running exchange can span backups or outlive the retention window.
- **Stages, events, and body reconstruction**:
  - `request_id` correlates `client_request`, `upstream_request` (after request/auth hooks), `upstream_response` (before response hooks/conversion), and `client_response` (including `/models`, native sub-routes, errors, and incremental SSE chunks) with Hook contexts and warnings.
  - Events are `start`, `headers`, `body`, `end`, and `exchange`. `exchange` reports whether an upstream call occurred and the completion reason (Hook-generated model lists and local rejections have no invented upstream exchange; unread or interrupted bodies end with `complete: false`).
  - Each 64 KiB `body` slice carries `sequence`, `size`, `encoding`, and `body`: **encode `"utf-8"` strings or decode `"base64"` strings, then concatenate in `sequence` order for a `request_id` and `stage` to reconstruct the exact bytes losslessly**.
- **Async writer and failure handling**: Records flow through a bounded async queue without blocking the HTTP event loop or dropping records on saturation, and graceful shutdown drains the queue before closing files. Debug initialization failures prevent startup; runtime write failures disable the affected debug file (or tracing for the worker) and log an error to `service.log` while allowing proxy requests to continue.
- **Redaction boundary**: Credential headers, `Cookie` / `Set-Cookie`, sensitive URL query parameters, and auth-hook patches are redacted in log metadata, and debug logging never dumps environment variables or config files. **Request and response bodies retain their full unredacted business content** (including prompts, tool payloads, and any secrets embedded in bodies).

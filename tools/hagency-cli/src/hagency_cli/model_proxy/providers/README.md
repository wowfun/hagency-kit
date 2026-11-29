# Provider adapters

[Model proxy guide](../../../../docs/services/model-proxy.md) | [Architecture](../../../../docs/architecture.md)

This package defines the declarative extension seam (`ProviderAdapter`) for upstream model-proxy provider families. An adapter owns static provider facts only:

- Default wire protocol (`openai_responses` or `openai_chat_completions`)
- Optional default `base_url`
- Credential shortcut header name and prefix (`Authorization: Bearer ` by default)
- Relative operation paths (`responses`, `chat/completions`) and `models_path`

Request forwarding, cross-protocol conversion, streaming, retries, deployment credentials, and model routing live in `model_proxy/server.py`, `conversion.py`, `config.py`, and per-deployment [provider hooks](../../../../docs/services/model-proxy.md#provider-hooks-config-dirhookspy) — never in an adapter.

## Adding an adapter

Adapters are resolved through `ProviderRegistry` (`providers` service, populated by `hgc.builtin.service` and any installed `hagency_cli.plugins` entry points in both CLI and worker processes) first, with automatic fallback to in-tree `providers/<name>.py` modules:

```python
from .base import PROTOCOL_CHAT, ProviderAdapter

ADAPTER = ProviderAdapter(
    name="acme",
    default_protocol=PROTOCOL_CHAT,
    default_base_url="https://api.acme.example/v1",
    api_key_header="X-Acme-Key",
    api_key_prefix="",
    models_path="models",
)
```

Guidelines:

- Adapter names must match `[a-z][a-z0-9_]*` and equal `ADAPTER.name`.
- Omit `default_base_url` when each deployment uses a custom endpoint URL.
- Set `models_path = None` only when the upstream family has no standard model-list endpoint; deployments can then supply model IDs via a hook's `fetch_models(ctx)` method (`created = 0`).
- `ADAPTER.validate()` runs automatically on load and rejects invalid protocols, leading slashes, `..` path segments, or unsafe header characters before the proxy starts.

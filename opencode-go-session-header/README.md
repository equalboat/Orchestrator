# OpenCode Go session header

OpenCode Go requires every model request to carry an `x-opencode-session` header. DSH's installed `opencode-go` provider adds it automatically for the models in its catalog. The custom `opencode-go-fast` provider in this profile serves `deepseek-v4.1-flash-fast`, which the installed catalog does not know about, so this small plugin fills in the same header for that route.

The header value is the current DSH session id. Auxiliary calls without a session id use a stable value derived from their purpose.

This plugin does not add any models. The provider and its models live in the desktop profile's `cordis.patch.yml` under the `llm-pi-ai` entry.

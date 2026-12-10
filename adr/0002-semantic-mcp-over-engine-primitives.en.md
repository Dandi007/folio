[简体中文](./0002-semantic-mcp-over-engine-primitives.md) | **English**

# ADR-0002: Separate 5 Engine Primitives from the Semantic MCP Surface

- **Status**: Accepted
- **Date**: 2026-12-10

## Context

The underlying document engine only needs 5 general primitives (`list / search / read / write / append`). Exposing those raw generic primitives directly to LLM agents creates ambiguity: can `append` target ordinary files? Why do `Index` updates and Free Doc edits share overloaded arguments? Conversely, generating full CRUD suites per entity (15+ tools) bloats the tool list and increases model selection overhead.

## Decision

Split the interface cleanly into two layers:
1. **Underlying Engine**: 5 minimal, general primitives (`list / search / read / write / append`) that are trivial to implement across any storage backend (SQLite, MongoDB, PostgreSQL).
2. **Semantic MCP Layer**: a thin adapter exposing 8 intent-clear tools (3 reads: `folio_list`, `folio_search`, `folio_read`; 3 first-class writes: `folio_create_case`, `folio_update_index`, `folio_add_golden_order`; 2 Free Doc writes: `folio_write_doc`, `folio_delete_doc`). Notably, **no generic `append` tool is exposed**—only the dedicated `folio_add_golden_order`.

## Consequences

- **Positive**: The engine stays tiny and swappable, while the agent-facing MCP surface stays compact (8 tools) and encodes first-class contracts directly into tool names and schemas.
- **Trade-off**: Introducing a new semantic operation requires updating both the adapter and the MCP spec (rare, since first-class citizens are intentionally fixed at two).

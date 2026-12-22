# ADR-0009 · Application metadata on Cases

Titles may repeat. Discovery needs structured criteria before pagination without reading files.

Store application fields under `Entry.meta.metadata`. Vellum applies `metaFilter` and replaces this key through `metaMerge` with Case CAS. Clients must merge concurrent changes after a conflict. Folio assigns no role semantics or permissions to these fields. HTTP and MCP share argument validation and dispatch.

[简体中文](./0006-simplify-v1-contract.md) | **English**

# ADR-0006: Simplify v1 Core Contract — Unify `index.md` File Model, Drop Redundant Constraints, and Decouple Multi-Tenant Extension

- **Status**: Accepted (supersedes the "5 engine primitives" mapping layer in [ADR-0002](./0002-semantic-mcp-over-engine-primitives.en.md), and amends the server-side `Index` section parser and `History.supersedes` rules in [ADR-0005](./0005-history-ledger-ckpt-and-drop-status-enum.en.md))
- **Date**: 2026-12-11

## Context

Reviewing the initial v1 contract through a strict YAGNI and implementation-complexity lens exposed several heavy carryovers from legacy multi-tenant servers and older-model guardrails:

1. **Global `request_id` idempotency table**: Folio already enforces `expected_revision` CAS against duplicate overwrites, leaving only rare `append` retries; forcing every storage backend to maintain an idempotency table, payload hashing, and `IDEMPOTENCY_CONFLICT` is poor ROI.
2. **Server-side `Index` section parser & locale-configured required sections**: Storing `Index` in `Case.body` with a bespoke `sections` JSON protocol, a fence-aware Markdown H1/H2 parser, and configurable section names forces models off uniform `Write / Edit` ergonomics and couples tag/metadata edits to `Index` CAS conflicts.
3. **`History` copying `supersedes` and H1–H3 checks**: `Golden Order` is a ledger of active rules where `supersedes` marks revoked decisions; `History` is an objective chronological log where past events are not "superseded."
4. **Custom `meta` map on free docs**: Exists solely for external binary `url / sha256` pointers while remaining uneditable via `folio_edit_doc`; plain Markdown links in the document body are simpler and directly readable by models.
5. **Mandatory revision continuity across delete-and-recreate**: Requiring a recreated file with the same name to continue incrementing the deleted file's `revision` burdens lightweight SQLite/filesystem backends for an edge case.
6. **Hard-binding multi-tenancy and read-only tool filtering into core conformance**: Conflicts with the goal that a minimal local single-user SQLite/directory implementation is fully conformant.
7. **"5 engine primitives" abstraction & missing `File` schema**: The `write` primitive had already become a 5-way catch-all, while `File` lacked a formal field table matching `Case`.

## Decision

1. **Unify on two formal schemas (`Case` + `File`), with all three first-class citizens as flat files**:
   - `Case` holds only case-level metadata (`id / title / archived / tags / revision / created_at / updated_at / created_by / updated_by`), updated via a dedicated `folio_update_case` tool.
   - `index.md`, `golden-order.md`, `history.md`, and all free docs share one `File` schema (`case_id / filename / body / revision / lines / bytes / created_at / updated_at / created_by / updated_by`).
   - `index.md` drops server-side section parsing and locale-configured required sections; it is read and edited through uniform `folio_read` (default when `filename` is omitted), `folio_write_doc`, and `folio_edit_doc`, retaining delete protection (`PROTECTED_FILE`) and the `8 KiB` soft size warning (`INDEX_TOO_LARGE`).
2. **Remove `request_id` idempotency**: Drop `request_id` and `IDEMPOTENCY_CONFLICT` from core write-gate invariants and MCP tools (hosted deployments may add transport-level idempotency if needed).
3. **Simplify `History`**: `folio_append_history` takes only `case_id`, `title`, and `body`—no `supersedes` and no H1–H3 fence parsing.
4. **Drop custom file `meta`**: Put external links and checksums directly in Markdown body text; set the default single-file limit to `1 MiB` (configurable by implementation).
5. **Simplify deletion semantics**: Deleted free docs disappear from `folio_list` while historical snapshots remain readable via `at_revision`, with no mandatory cross-deletion revision continuity.
6. **Split Multi-Tenant & Auth into an Optional Deployment Profile**: Core write-gate invariants shrink to 4 universal rules (`INV-1` Revision CAS, `INV-2` Version snapshots, `INV-3` First-class protection, `INV-4` Explicit archive & activity timestamps). Single-user local implementations pass all 6 core conformance checks out of the box; multi-tenant and read-only isolation become optional check #7.
7. **Drop the redundant "5 engine primitives" mapping layer**: Define the contract directly via `Case` + `File` schemas, 4 write-gate invariants, and 10 semantic MCP tools.

## Consequences

- **Positive**: Symmetric data model (`Case` metadata + flat `File` set); models use one uniform `Read / Write / Edit` mental model across `index.md` and every free doc; error codes drop from 10 to 7 core codes (+ 1 extension code `FORBIDDEN`); a conformant local SQLite server fits in a few hundred lines.
- **Trade-off**: `index.md` section layout is guided by the default scaffold in `folio_create_case` and the `ckpt` Skill rather than hard server-side Markdown parsing; hosted multi-tenant deployments implement the optional Auth/Tenant profile explicitly.

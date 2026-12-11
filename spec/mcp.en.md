[简体中文](./mcp.md) | **English**

# Folio Semantic MCP Specification (v1)

> This document specifies the agent-facing MCP tool surface, error codes, `initialize` instructions, and black-box conformance checklist.
> The MCP layer sits thinly over the [5 engine primitives](./engine.en.md), encoding first-class rules directly into tool names and schemas (see [ADR-0002](../adr/0002-semantic-mcp-over-engine-primitives.en.md)).

---

## 1. Tool Inventory (10 Tools; Read-Only Credentials Expose Only the First 3)

### 1.1 Read & Discovery (3 tools, read-only safe)

1. **`folio_list`**
   - Input: `case_id?`, `updated_since?` (ISO 8601 lower bound), `tag?`, `include_archived?` (default `false`), `limit?`, `cursor?`
   - Behavior: lists non-archived Cases sorted by `updated_at DESC` when `case_id` is omitted; lists all flat files inside the Case in one shot (with `revision`, `lines`, and `bytes`) when `case_id` is provided.
2. **`folio_search`**
   - Input: `q` (required), `case_id?`, `include_archived?` (default `false`), `limit?`
   - Behavior: full-text search across or within a Case (including `History` chunks), returning lightweight hits with `filename`, **matching `line` number**, `snippet`, and `revision`.
3. **`folio_read`**
   - Input: `case_id` (required), `filename?` (omit for `Index`; `"golden-order.md"` / `"history.md"` for ledgers; any flat filename for Free Docs), `start_line?`, `end_line?` (1-based inclusive), `at_revision?`
   - Behavior: reads a line-numbered slice or historical revision snapshot (returning `total_lines` and `has_more`) without forcing full-file loads.

### 1.2 Case & First-Class Writes (4 tools)

4. **`folio_create_case`**
   - Input: `title` (required), `sections?`, `tags?`, `request_id?`
   - Behavior: creates a Case with an initialized `Index` skeleton (required sections pinned at top) and empty append-only `golden-order.md` and `history.md`.
5. **`folio_update_index`**
   - Input: `case_id` (required), `expected_revision` (required), `sections?` (`Record<string, string | null>` — only pass changed sections; `null` deletes non-required sections), `title?`, `archived?`, `tags?`, `request_id?`
   - Behavior: incrementally updates the one-page `Index` in final state and/or explicitly updates Case metadata/archive flag; emits `INDEX_TOO_LARGE` warning if rendered `Index` exceeds `8 KiB`.
6. **`folio_add_golden_order`**
   - Input: `case_id` (required), `title` (single-line summary, required), `quote` (key human quote, required), `source?` (provenance such as session/message ID or timestamp), `points?` (aligned bullet points), `supersedes?` (array of superseded `#n` positive integers), `request_id?`
   - Behavior: dedicated append-only entry writer for `golden-order.md`.
7. **`folio_append_history`**
   - Input: `case_id` (required), `title` (single-line summary, required), `body` (progress, milestone evidence, or superseded context for this chunk, required; no unfenced H1–H3 headings), `supersedes?` (optional array of superseded `#n` history numbers), `request_id?`
   - Behavior: dedicated append-only chunk writer for `history.md`. **No generic `append` tool is exposed**, keeping both ledgers unmistakable.

### 1.3 Free Doc Writes & Edits (3 tools, matching native LLM `Write / Edit` habits)

8. **`folio_write_doc`**
   - Input: `case_id` (required), `filename` (required, flat filename—`/`, `"golden-order.md"`, and `"history.md"` forbidden), `body` (required), `expected_revision?` (omit on create; required on full overwrite), `meta?` (e.g. binary pointer `url` / `sha256`), `request_id?`
   - Behavior: creates a Free Doc or replaces its full content; receipt returns the fresh `revision / lines / bytes` so follow-up edits need no re-read.
9. **`folio_edit_doc`**
   - Input: `case_id` (required), `filename` (required, `/`, `"golden-order.md"`, and `"history.md"` forbidden), `expected_revision` (required), `edits` (`[{old, new}]`, required, surgical exact replacement), `request_id?`
   - Behavior: targeted partial edit aligned with LLM native `Edit` habits. Receipt returns fresh `revision / lines / bytes` for consecutive edits without re-reading; ambiguity errors return matching line numbers directly.
10. **`folio_delete_doc`**
    - Input: `case_id` (required), `filename` (required, `/`, `"golden-order.md"`, and `"history.md"` forbidden), `expected_revision` (required), `request_id?`
    - Behavior: soft-deletes a Free Doc (snapshots preserved; recreating the same filename later continues incrementing `revision`).

---

## 2. MCP `initialize` Instructions

During MCP `initialize`, the server returns concise `instructions` (tailored for read-write vs. read-only credentials) reminding the agent to:

- Read `Index` first via `folio_read` and load Free Docs on demand rather than dumping the whole Case;
- Distill and align human intent before calling `folio_add_golden_order`;
- Refresh `Index` in final state on milestone or handoff;
- On read-only connections, apply existing context without attempting writes.

---

## 3. Error Codes

Domain failures return normal MCP tool errors (`isError: true`) with a structured `code` and an actionable `message` so agents can self-correct:

| Code | Trigger | Agent Self-Correction |
|---|---|---|
| `NOT_FOUND` | Case, file, or `at_revision` does not exist | Verify `case_id` or `filename` via `folio_list` |
| `REVISION_CONFLICT` | `expected_revision` does not match current revision | Call `folio_read`, merge concurrent changes, retry with a new `request_id` |
| `IDEMPOTENCY_CONFLICT` | Reused `request_id` with a different payload | Use a fresh `request_id` for changed content |
| `APPEND_ONLY` | Attempted `folio_write_doc` / `folio_edit_doc` / `folio_delete_doc` on `golden-order.md` or `history.md` | Use `folio_add_golden_order` or `folio_append_history` instead |
| `INDEX_SECTION_REQUIRED` | Attempted to delete a required `Index` section | Pass `""` to clear content; `null` is not allowed |
| `INDEX_SECTION_HEADING` | Unfenced `#` or `##` heading inside an `Index` section body | Use `###` or deeper inside section bodies |
| `SUPERSEDES_NOT_FOUND` | Referenced `#n` in `supersedes` does not exist | Read `golden-order.md` to verify existing entry numbers |
| `EDIT_NOT_FOUND` / `EDIT_AMBIGUOUS` | `edits[].old` matched 0 or multiple locations (`EDIT_AMBIGUOUS` includes matching line numbers) | Add surrounding context using the returned line numbers without re-reading the whole file |
| `INVALID_INPUT` | Filename contains `/`, length exceeded, missing required field, > 8 MiB, etc. | Fix the indicated field per error details |
| `FORBIDDEN` | Invalid token, write attempted with read-only token, or cross-tenant access | Stop writing and report insufficient permissions |

---

## 4. Black-Box Conformance Checklist

Any Folio server implementation (SQLite, MongoDB, or third-party) must pass these 8 black-box tests:

1. **Case & scaffold**: `folio_create_case` creates `revision=1` `Index` (with all required sections pinned at top) and empty `golden-order.md` and `history.md`; `tags` are lowercased and deduplicated.
2. **`Index` write gate & size guardrail**: partial `sections` updates preserve untouched sections; `null` deletes optional sections but returns `INDEX_SECTION_REQUIRED` for required sections; unfenced `##` returns `INDEX_SECTION_HEADING` while fenced `##` is allowed; rendered `Index` > `8 KiB` succeeds with an `INDEX_TOO_LARGE` warning.
3. **`Golden Order` & `History` append-only**: `folio_add_golden_order` and `folio_append_history` auto-number `#1`, `#2` and validate `supersedes`; `folio_write_doc` / `folio_edit_doc` / `folio_delete_doc` targeting either ledger return `APPEND_ONLY`.
4. **Flat Free Docs & consecutive no-reread edits**: flat filenames (e.g. `survey.md`) work while nested paths (`research/a.md`, `../escape.md`) are rejected; after `folio_write_doc`, two consecutive `folio_edit_doc` calls succeed using receipt `revision` values without re-reading; `EDIT_AMBIGUOUS` returns matching line numbers.
5. **CAS & idempotency**: stale `expected_revision` returns `REVISION_CONFLICT`; repeated `request_id` with identical payload returns `replayed: true` without incrementing `revision`; changed payload returns `IDEMPOTENCY_CONFLICT`.
6. **Versioning & soft-delete revival**: `folio_read(at_revision=1)` returns the historical snapshot; soft-deleted Free Docs disappear from `folio_list` and continue incrementing `revision` if recreated with the same filename.
7. **Explicit archive & line-based progressive disclosure**: writing Free Docs or appending ledgers on an `archived: true` Case keeps `archived=true`; `folio_list` sorts by `updated_at DESC`, hides archived Cases by default, and supports `updated_since`; `folio_search` returns matching line numbers including `History` chunks; `folio_read(start_line, end_line)` returns line-numbered slices and `has_more`.
8. **Tenant & read-only isolation**: cross-tenant reads/writes are denied; read-only credentials omit write tools from `tools/list` and return `FORBIDDEN` if write tools are invoked directly.

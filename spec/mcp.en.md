[简体中文](./mcp.md) | **English**

# Folio MCP Tool Specification (v1)

> This specification defines the MCP tool surface exposed to AI agents, error codes, `initialize` instructions, and the black-box conformance checklist.
> Built directly on the [Data Model & Write-Gate Contract](./engine.en.md), it aligns with native LLM file ergonomics while enforcing first-class guardrails (see [ADR-0004](../adr/0004-flat-case-and-llm-ergonomic-edits.en.md) and [ADR-0006](../adr/0006-simplify-v1-contract.en.md)).

---

## 1. Tool Surface (10 tools total; read-only credentials expose only the first 3 when Auth is enabled)

### Case Metadata

Prefer `metadata_patch` on `folio_update_case` for partial updates. Send an object with `expected_revision`. Merge nested objects recursively, delete keys with `null`, and replace arrays and scalar values. For example, `{"app":{"color":null}}` removes the color while retaining the role. An empty patch leaves the fields unchanged. Supplying both `metadata` and `metadata_patch` returns `INVALID_INPUT`.

`folio_create_case` and `folio_update_case` accept an optional JSON object `metadata`. With `expected_revision`, updates replace the entire object. Omit it to preserve the value or pass `{}` to clear it. Creation, updates and both `folio_list` modes return it. Existing entries default to `{}`.

For collection listing, `metadata_filter` uses JSON containment, e.g. `{"app":{"role":"editor"}}`. An empty filter matches all. The server combines this with `pinned`, tag, archive and visibility filters before cursor pagination. Supplying it alongside `case_id` is invalid.

HTTP clients POST the same arguments to `/v1/cases/create`, `/v1/cases/update` or `/v1/cases/list`. Responses contain the result directly, without an MCP envelope. The same authentication and scope checks apply.

Choose `template` on `folio_create_case`. The MCP schema lists all available names. The defaults are `work` for ordinary Cases and `memory` for `kind="memory"`. Passing `template="memory"` selects the memory namespace. Conflicting kind and template, unknown names and `index_body` without a writable index return `INVALID_INPUT`. Creation metadata overrides template defaults by top-level key. `empty` starts with zero files.

Creation, listing and updates report `template` when known and `fixed_files`. These fields are read-only. Use `metadata_filter` for discovery. See [template definitions](./engine.en.md#templates).

`folio_list(case_id)` returns an optional `rule` per file. `protected` permits text updates only. `append_only` requires the corresponding ledger tool. Those tools reject ordinary files. Without a rule even a root Work filename is an ordinary file. Default reads return `NOT_FOUND` when `index.md` is absent. The cover size warning applies only to protected covers.

### 1.1 Read & Discover (3 tools, read-only safe)

1. **`folio_list`**
   - Input: `case_id?`, `prefix?` (only valid with `case_id`; literal relative path prefix filter), `updated_since?` (ISO 8601 lower bound), `tag?`, `include_archived?` (default `false`), `limit?`, `cursor?`, `kind?`, `pinned?`, `metadata_filter?`
   - Behavior: Without `case_id`, lists non-archived Cases sorted by `updated_at` descending (lightweight metadata only). With `case_id`, returns that Case's metadata alongside all (or `prefix`-matching) files in one shot (`filename`, `content_kind`, `mime_type`, `sha256`, `revision`, `lines`, `bytes`, `updated_at`).
2. **`folio_search`**
   - Input: `q` (required), `case_id?`, `include_archived?` (default `false`), `limit?`
   - Behavior: Full-text search across Cases or scoped to one Case (covering `index.md`, free docs, both ledgers, and binary filenames/titles), returning lightweight hits with `case_id`, `filename`, **matching `line` number** (`0` for binary files), `snippet`, `revision`, `lines`, and `bytes`.
3. **`folio_read`**
   - Input: `case_id` (required), `filename?` (defaults to `"index.md"`), `start_line?`, `end_line?` (1-based inclusive range; default cap 400 lines or 32 KiB), `at_revision?`
   - Behavior: For text files, returns full file metadata plus line-numbered content and `total_lines / start_line / end_line / has_more`. For binary files, returns structured metadata (`content_kind: "binary"`, `mime_type`, `sha256`, `bytes`, `revision`) and `download_path` without returning raw bytes or base64.

### 1.2 Case Metadata (2 tools)

4. **`folio_create_case`**
   - Input: `title` (required), `kind?`, `template?`, `index_body?` (optional initial `index.md` body; minimal default scaffold generated if omitted), `tags?`, `description?`, `pinned?`, `metadata?`
   - Behavior: By default creates a Work Case (`revision=1`) along with `index.md` (`revision=1`) and empty append-only `golden-order.md` and `history.md`.
5. **`folio_update_case`**
   - Input: `case_id` (required), `expected_revision` (required, Case metadata revision), `title?`, `archived?`, `tags?`, `description?`, `pinned?`, `metadata?`, `metadata_patch?`
   - Behavior: Explicitly updates Case-level metadata or archive state, fully decoupled from file revisions. Returns updated Case `revision` and `updated_at`.

### 1.3 Append-Only Ledgers (2 tools)

6. **`folio_add_golden_order`**
   - Input: `case_id` (required), `title` (single-line summary, required), `quote` (key human quote, required), `source?` (provenance such as session/msg ID or timestamp), `points?` (aligned bullet points), `supersedes?` (positive entry numbers replaced)
   - Behavior: Appends a numbered entry to `golden-order.md`, atomically allocating `#n` and validating `supersedes`. Returns `revision / entry(#n) / lines / bytes / updated_at`.
7. **`folio_append_history`**
   - Input: `case_id` (required), `title` (single-line summary, required), `body` (milestone progress, key evidence, or superseded context for this chunk, required)
   - Behavior: Appends a numbered process chunk to `history.md`, atomically allocating `#n`. **No generic `append` tool is exposed**, keeping both ledgers orthogonal and misuse-proof.

### 1.4 Uniform File Write & Edit (3 tools, covering `index.md` and all free docs)

8. **`folio_write_doc`**
   - Input: `case_id` (required), `filename` (required, valid relative path; append-only files forbidden), `body` (required), `expected_revision?` (omit when creating a new free doc; required when overwriting an existing file or `index.md`)
   - Behavior: Creates a text free doc or replaces `index.md` / an existing text free doc (overwriting a binary file fails with `CONTENT_KIND_MISMATCH`); writing protected `index.md` beyond `8 KiB` succeeds with an `INDEX_TOO_LARGE` warning. Returns updated `revision / lines / bytes / updated_at` so follow-up edits require no re-read.
9. **`folio_edit_doc`**
   - Input: `case_id` (required), `filename` (required, valid relative path; append-only files forbidden), `expected_revision` (required), `edits` (`[{old, new}]`, required, exact targeted replacements)
   - Behavior: Targeted in-place edits matching native LLM `Edit` ergonomics (rejecting binary files with `BINARY_FILE`) for both `index.md` and free docs (editing `index.md` beyond `8 KiB` emits `INDEX_TOO_LARGE`). Returns updated `revision / lines / bytes / updated_at`; on ambiguous matches, returns matching line numbers directly.
10. **`folio_delete_doc`**
    - Input: `case_id` (required), `filename` (required, valid relative path; protected and append-only files forbidden), `expected_revision` (required)
    - Behavior: Deletes a text or binary free doc (hides it from default listings while preserving prior snapshots readable via `at_revision`).

### 1.5 Streaming HTTP Binary Endpoints (Bearer Auth)

- `PUT /v1/cases/:case_id/files/<path>[?expected_revision=N]` (also supports `If-Match` and `Content-Type`, default `100 MiB` cap): streams a binary file and returns `{ case_id, filename, content_kind, mime_type, bytes, sha256, revision, updated_at, updated_by }`.
- `GET /v1/cases/:case_id/files/<path>[?at_revision=N]`: streams raw bytes (works for both binary and text files) with `Content-Type`, `Content-Length`, `ETag`, `X-Folio-Revision`, `X-Folio-Content-Kind`, and `X-Folio-Sha256`.
- `DELETE /v1/cases/:case_id/files/<path>?expected_revision=N` (supports `If-Match`): deletes a free doc.

---

## 2. MCP `initialize` Instructions

The server injects a concise prompt in MCP `initialize` `instructions` (noting read-only mode when applicable), reminding connected agents to:

- For an unfamiliar Case, call `folio_list(case_id)` first. Read existing files by name. An empty file list is valid. Apply the Work workflow below only to Work Cases with protected cover and append-only ledgers. Never create a missing cover or ledger implicitly.
- For Work Cases, read the one-page `index.md` first via `folio_read(case_id)` before selectively reading free docs;
- Distill and align human intent before calling `folio_add_golden_order`;
- On milestones or handoffs, log progress to `history.md`, update authoritative free docs, and refresh `index.md` to final state.

---

## 3. Unified Error Codes

Business errors return standard MCP tool errors (`isError: true`) with a structured `code` and self-correcting `message`:

| Error Code | Trigger | Agent Self-Correction |
|---|---|---|
| `NOT_FOUND` | Case, file, or `at_revision` does not exist | Verify `case_id` or `filename` via `folio_list` |
| `REVISION_CONFLICT` | `expected_revision` does not match current revision | Re-read via `folio_read` (or `folio_list(case_id)` for Case metadata), merge concurrent changes, and retry |
| `APPEND_ONLY` | Attempting `folio_write_doc` / `folio_edit_doc` / `folio_delete_doc` on Work ledgers `golden-order.md` or `history.md` | Use `folio_add_golden_order` or `folio_append_history` instead |
| `PROTECTED_FILE` | Attempting `folio_delete_doc` on protected `index.md` | A protected cover cannot be deleted; update it with `folio_write_doc` or `folio_edit_doc` |
| `SUPERSEDES_NOT_FOUND` | `supersedes` in `folio_add_golden_order` references a nonexistent `#n` | Read `golden-order.md` to confirm existing entry numbers |
| `EDIT_NOT_FOUND` / `EDIT_AMBIGUOUS` | `edits[].old` matched zero or multiple locations (`EDIT_AMBIGUOUS` includes matching line numbers) | Add surrounding context lines using the returned line numbers—no full re-read needed |
| `BINARY_FILE` / `CONTENT_KIND_MISMATCH` | Text edit/overwrite on a binary file, or binary write onto an existing text file | Use HTTP `/v1/cases/:case_id/files/<path>` or `folio-cli asset` for binaries; delete and recreate to switch content kind |
| `STORAGE_UNAVAILABLE` | S3 binary storage unconfigured, unreachable, or failed byte/digest integrity check | Only binary paths fail (HTTP `503`); verify S3 config/connectivity while text operations continue |
| `INVALID_INPUT` | Invalid path traversal (`..`, leading/trailing `/`, `//`, `\`), missing required fields, size limit exceeded, etc. | Fix the parameter indicated in the message |
| `FORBIDDEN` *(Optional Auth Profile)* | Invalid credential, read-only credential calling a write tool, or cross-tenant access | Stop writing and report insufficient permissions |

---

## 4. Black-Box Conformance Checklist

### 4.1 Core Required Checks (6 items, all implementations)

1. **Work Case Scaffold & Independent Metadata**: `folio_create_case` creates a `revision=1` Case plus `index.md`, `golden-order.md`, and `history.md`; `tags` are lowercased and deduplicated; `folio_update_case` increments Case `revision` without altering `index.md`'s revision.
2. **Work Case First-Class Protection & `index.md` Guardrail**: `index.md` supports `folio_write_doc` / `folio_edit_doc`, succeeds above `8 KiB` with `INDEX_TOO_LARGE`, and rejects `folio_delete_doc` with `PROTECTED_FILE`; `folio_add_golden_order` auto-numbers `#1`, `#2` and validates `supersedes`; `folio_append_history` auto-numbers `#1`, `#2`; `write / edit / delete` on either ledger returns `APPEND_ONLY`.
3. **Virtual Relative Paths & Chained No-Reread Edits**: Root and S3-style relative paths (e.g., `survey.md`, `phase4/notes.md`) succeed while traversal or malformed paths (`../escape.md`, `/abs.md`, `a//b.md`) fail with `INVALID_INPUT`; after `folio_write_doc`, two chained `folio_edit_doc` calls using the returned `revision` succeed without re-reading; `EDIT_AMBIGUOUS` returns matching line numbers.
4. **Concurrency CAS & Snapshots**: Stale `expected_revision` (on Case metadata or any file) returns `REVISION_CONFLICT`; `folio_read(at_revision=1)` returns the prior snapshot; deleting a free doc hides it from `folio_list` while earlier snapshots remain readable via `at_revision`.
5. **Explicit Archive & Recency Sorting**: Writing or appending files inside an `archived: true` Case refreshes `updated_at` without clearing `archived: true`; `folio_list` hides archived Cases by default, sorts by `updated_at` descending, and supports `updated_since` and `tag`. Verify discovery before pagination, sibling preservation, null deletion, array replacement and stale revision rejection over HTTP and MCP.
6. **Progressive Disclosure & Line-Numbered Search**: `folio_read(case_id)` without `filename` reads `index.md`; `start_line / end_line` returns line-numbered ranges and `has_more`; `folio_search` returns matching line numbers across `index.md`, `golden-order.md`, `history.md`, and free docs.

### 4.2 Optional Extension Check (1 item, when Multi-Tenant & Auth Profile is enabled)

7. **Tenant & Read-Only Isolation**: Cross-tenant data is invisible and unwritable; read-only credentials omit write tools from `tools/list` and return `FORBIDDEN` if a write tool is invoked directly.

See **[spec/testing.en.md](./testing.en.md)** for the full pure-Docker black-box E2E architecture, stateful model-based verification, and tiered acceptance model.

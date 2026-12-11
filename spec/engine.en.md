[简体中文](./engine.md) | **English**

# Folio Data Model & Write-Gate Contract (v1)

> This specification defines Folio's data schemas, first-class guardrails, core write-gate invariants, and optional multi-tenant deployment profile.
> It is **completely storage-agnostic**: whether backed by a single-file local SQLite database, local files, MongoDB, or PostgreSQL, any implementation satisfying the core model and 4 invariants is a conformant Folio server.

---

## 1. Data Model

Every **Case** consists of case-level metadata plus a flat, single-level collection of files (see [ADR-0004](../adr/0004-flat-case-and-llm-ergonomic-edits.en.md) and [ADR-0006](../adr/0006-simplify-v1-contract.en.md)).

### 1.1 Case (Case-Level Metadata)

| Field | Type | Description |
|---|---|---|
| `id` | `string` | Unique immutable identifier, recommended format `c-<6hex>` (or implementation prefix) |
| `title` | `string` | Case title, free text, non-empty (≤ 300 chars), not required to be unique |
| `archived` | `boolean` | Archive flag, default `false` (hidden from default listing when `true`; recency is reflected by `updated_at`) |
| `tags` | `string[]` | Optional tags; server normalizes to lowercase and deduplicates |
| `revision` | `integer` | Case metadata revision, starts at `1`, increments by `+1` on explicit metadata updates |
| `created_at` / `updated_at` | `ISO 8601` | UTC timestamps (any file write, append, or delete inside the Case also refreshes `updated_at`) |
| `created_by` / `updated_by` | `string` | Writer identity (`actor`; local single-user servers may default to `"local"`) |

### 1.2 File (Flat Files)

Every document inside a Case—both the three first-class citizens and all free docs—shares one uniform `File` schema in a flat single-level namespace (no nested directories):

| Field | Type | Description |
|---|---|---|
| `case_id` | `string` | Owning Case ID |
| `filename` | `string` | Flat single-level filename (≤ 255 chars; `/`, `\`, control chars, `.`, and `..` forbidden); `<case_id>/<filename>` is the unique address |
| `body` | `string` | UTF-8 plain text content (default single-file limit `1 MiB`, configurable by implementation) |
| `revision` | `integer` | Per-file independent revision, starts at `1`, increments by `+1` on each update or append; concurrent edits to different files never block one another |
| `lines` | `integer` | Total line count (supports progressive disclosure and line-range reads) |
| `bytes` | `integer` | UTF-8 byte length of `body` |
| `created_at` / `updated_at` | `ISO 8601` | UTC timestamps |
| `created_by` / `updated_by` | `string` | Writer identity (`actor`) |

> **Plain-Text Boundary**: Screenshots, recordings, archives, and other large binaries do not belong in the document store. When referencing them, put the external URL and a short note/checksum directly in Markdown body text—there is no separate per-file custom `meta` map.

### 1.3 Three First-Class Citizens

Exactly three reserved filenames per Case carry server-side contract guardrails (see [ADR-0005](../adr/0005-history-ledger-ckpt-and-drop-status-enum.en.md) and [ADR-0006](../adr/0006-simplify-v1-contract.en.md)):

1. **`index.md` (One-Page Cover)**
   - Role: The entry page of a Case holding the **final-state** overview—goal, current status, next steps, open questions, and material directory.
   - Guardrails: Scaffolded automatically when a Case is created; read and edited via the same uniform `Write / Edit` tools as free docs (reading a Case without specifying `filename` defaults to `index.md`); **cannot be deleted** (`PROTECTED_FILE`).
   - Soft size guardrail: If the saved `index.md` exceeds the threshold (default `8 KiB`), the write succeeds and returns an `INDEX_TOO_LARGE` warning prompting detail to be split into free docs.

2. **`golden-order.md` (Human-Intent Ledger — named after the Golden Order in *Elden Ring*)**
   - Role: Records distilled, aligned human constraints, intent, and trade-offs with original quotes and provenance.
   - Guardrails: **Strictly append-only**. Any `write / edit / delete` request is rejected (`APPEND_ONLY`).
   - Numbering & superseding: Server assigns the date (default deployment timezone `YYYY-MM-DD`) and monotonic entry number `#n` (starting at `1`). When the human changes direction, append a new entry with `supersedes: [old_ids...]`; the server verifies all referenced entry numbers exist (`SUPERSEDES_NOT_FOUND` otherwise).

3. **`history.md` (Process Ledger)**
   - Role: Records milestones, evolution, and superseded conclusions as numbered chunks—serving as an audit trail behind final-state docs, read via search only when tracing provenance.
   - Guardrails: **Strictly append-only**. Any `write / edit / delete` request is rejected (`APPEND_ONLY`).
   - Format: Server assigns the date and monotonic entry number `#n`; each entry consists solely of a single-line `title` and Markdown `body`.

All other flat filenames (e.g., `context.md`, `survey.md`, `design.md`) are **free docs**: no server-imposed template or heading schema; semantically each maintains the latest, most accurate final state for its topic.

---

## 2. Core Write-Gate Invariants

All writes pass through a single write gate enforcing **4 universal invariants** across every storage backend:

- **`INV-1` Optimistic Concurrency (Revision CAS)**: Updating Case metadata, or updating/editing/deleting an existing file, requires `expected_revision`. A mismatch is rejected with `REVISION_CONFLICT` (including the current `revision`). Appending to `golden-order.md` or `history.md` atomically allocates the next entry number without `expected_revision`.
- **`INV-2` Full Version Snapshots (Versioning)**: Before every update, append, or delete, the server atomically stores a snapshot of the previous state so any prior version can be read via `at_revision`. Deleting a free doc hides it from default listings while keeping its prior snapshots readable by `at_revision` (cross-deletion revision continuity on recreate is not required).
- **`INV-3` First-Class Protection**: `golden-order.md` and `history.md` reject any non-append write/edit/delete (`APPEND_ONLY`); `index.md` rejects deletion (`PROTECTED_FILE`) and emits an `INDEX_TOO_LARGE` soft warning above `8 KiB`.
- **`INV-4` Explicit Archive & Activity Timestamps**: Writing, appending, or deleting files refreshes the owning Case's `updated_at`, but **never** implicitly clears `archived: true`; `archived` changes only via explicit Case metadata updates.

---

## 3. Optional Deployment Profile: Multi-Tenant & Auth

Single-user local deployments (such as a single-file SQLite server or local directory daemon) are fully conformant by implementing Sections 1–2 alone. Shared team or hosted deployments may optionally enable:

- **Tenant Isolation**: Every read, list, search, and write is strictly scoped to the credential's `tenant`; cross-tenant data is invisible and unwritable.
- **Verified Attribution**: Derive `actor` from authenticated credentials for `created_by` / `updated_by`.
- **Read-Only Credential Isolation**: Read-only credentials expose only the 3 read tools (`folio_list`, `folio_search`, `folio_read`) in MCP `tools/list`, and reject any write call with `FORBIDDEN`.

See **[spec/mcp.en.md](./mcp.en.md)** for the agent-facing MCP tool surface, error codes, and black-box conformance checklist.

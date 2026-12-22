[简体中文](./engine.md) | **English**

# Folio Data Model & Write-Gate Contract (v1)

> This specification defines Folio's data schemas, first-class guardrails, core write-gate invariants, and optional multi-tenant deployment profile.
> It is **completely storage-agnostic**: whether backed by a single-file local SQLite database, local files, MongoDB, or PostgreSQL, any implementation satisfying the core model and 4 invariants is a conformant Folio server.

---

## 1. Data Model

Every **Case** consists of case-level metadata plus a collection of files addressed by S3-style relative virtual paths (see [ADR-0004](../adr/0004-flat-case-and-llm-ergonomic-edits.en.md), [ADR-0006](../adr/0006-simplify-v1-contract.en.md), and [ADR-0008](../adr/0008-virtual-paths-and-s3-binary-files.en.md)).

### 1.1 Case (Case-Level Metadata)

| Field | Type | Description |
|---|---|---|
| `id` | `string` | Unique immutable identifier, recommended format `c-<6hex>` (or implementation prefix) |
| `title` | `string` | Case title, free text, non-empty (≤ 300 chars), not required to be unique |
| `metadata` | JSON object | Application fields, default `{}`. Shares the Case revision. Independent of `description`, `pinned`, access rights and file revisions. |
| `archived` | `boolean` | Archive flag, default `false` (hidden from default listing when `true`; recency is reflected by `updated_at`) |
| `tags` | `string[]` | Optional tags; server normalizes to lowercase and deduplicates |
| `revision` | `integer` | Case metadata revision, starts at `1`, increments by `+1` on explicit metadata updates |
| `created_at` / `updated_at` | `ISO 8601` | UTC timestamps (any file write, append, or delete inside the Case also refreshes `updated_at`) |
| `created_by` / `updated_by` | `string` | Writer identity (`actor`; local single-user servers may default to `"local"`) |

### 1.2 File (Virtual Relative Paths + Unified Text/Binary Model)

Every file inside a Case—both the three root first-class citizens and all free docs (text or optional S3-backed binary assets)—shares one uniform `File` schema with no directory entities, organized via `/`-delimited relative keys and literal `prefix` filtering:

| Field | Type | Description |
|---|---|---|
| `case_id` | `string` | Owning Case ID |
| `filename` | `string` | S3-style relative POSIX path (total `1–512` chars, each segment `1–255`; leading/trailing `/`, `//`, `\`, control chars, `.`, and `..` forbidden); `<case_id>/<filename>` is the unique address |
| `content_kind` | `"text" \| "binary"` | Content kind (default `"text"`); silent cross-kind overwrite on a live path is rejected (`CONTENT_KIND_MISMATCH`) |
| `mime_type` | `string` | Media type (defaults to `text/plain; charset=utf-8` for text, `application/octet-stream` for binary) |
| `sha256` | `string \| null` | 64-char lowercase hex SHA-256 digest for binary files (`null` for text rows) |
| `body` | `string` | UTF-8 plain text body (default limit `1 MiB`); empty string for binary files whose raw bytes live in pluggable S3-compatible object storage under tenant-scoped content-addressed keys (default limit `100 MiB`) |
| `revision` | `integer` | Per-file independent revision, starts at `1`, increments by `+1` on each update or append; concurrent edits to different files never block one another |
| `lines` | `integer` | Total line count for text files (`0` for binary files) |
| `bytes` | `integer` | UTF-8 or raw binary byte length |
| `created_at` / `updated_at` | `ISO 8601` | UTC timestamps |
| `created_by` / `updated_by` | `string` | Writer identity (`actor`) |

> **Optional S3 Binary Storage**: When S3 is unconfigured or unavailable, only binary operations return `STORAGE_UNAVAILABLE` (HTTP `503`); all plain-text MCP operations remain unaffected.

<a id="templates"></a>

### Declarative Case templates

Templates initialize files, Metadata and rules once. The instance keeps its own rules after a template changes or disappears. `memory` limits the inventory to one protected `index.md`. The `agent`, `user` and `workspace` templates start with an editable `AGENTS.md` and set `metadata.role` to the template name. Applications interpret these fields.

The optional `FOLIO_TEMPLATES_FILE` points to a server-local UTF-8 JSON file read once at startup, shared across tenants. Use public defaults only. Restart to reload. Invalid definitions and collisions with built-in names prevent startup.

```json
{
  "project": {
    "metadata": { "category": "project" },
    "fixed_files": true,
    "files": {
      "notes/main.md": { "body": "# {{title}}", "rule": "protected" }
    }
  }
}
```

Each named definition requires a `files` object keyed by relative path. Optional `metadata` is an object. Each body defaults to empty text. Only `{{title}}` is expanded, once, in template bodies. Omit `rule` for a free file. `protected` allows text updates only. `append_only` starts empty and is supported only for the two root ledger paths with dedicated append tools. With `fixed_files: true`, all files must declare a rule and the inventory cannot change. Otherwise additional files are allowed.

### 1.3 Work scaffold and file rules

The server stores initial files and their rules atomically on creation. Template changes never affect existing instances. Existing stores require an offline [template migration](../adr/0013-materialize-templates.en.md). Missing snapshots block file mutations. An empty scaffold reserves no names, including `index.md`. Memory Cards always have a single protected text file.

A Case can start with zero files (`template: "empty"`). Omitting `template` chooses the Work scaffold. Its three initial files carry the following rules.

1. **`index.md` (One-Page Cover)**
   - Role: The entry page of a Case holding the **final-state** overview—goal, current status, next steps, open questions, and material directory.
   - Guardrails: Scaffolded automatically when a Work Case is created; read and edited via the same uniform `Write / Edit` tools as free docs (reading a Case without specifying `filename` defaults to `index.md`); **cannot be deleted** (`PROTECTED_FILE`).
   - Soft size guardrail: If the saved `index.md` exceeds the threshold (default `8 KiB`), the write succeeds and returns an `INDEX_TOO_LARGE` warning prompting detail to be split into free docs.

2. **`golden-order.md` (Human-Intent Ledger — named after the Golden Order in *Elden Ring*)**
   - Role: Records distilled, aligned human constraints, intent, and trade-offs with original quotes and provenance.
   - Guardrails: **Strictly append-only**. Any `write / edit / delete` request is rejected (`APPEND_ONLY`).
   - Numbering & superseding: Server assigns the date (default deployment timezone `YYYY-MM-DD`) and monotonic entry number `#n` (starting at `1`). When the human changes direction, append a new entry with `supersedes: [old_ids...]`; the server verifies all referenced entry numbers exist (`SUPERSEDES_NOT_FOUND` otherwise).

3. **`history.md` (Process Ledger)**
   - Role: Records milestones, evolution, and superseded conclusions as numbered chunks—serving as an audit trail behind final-state docs, read via search only when tracing provenance.
   - Guardrails: **Strictly append-only**. Any `write / edit / delete` request is rejected (`APPEND_ONLY`).
   - Format: Server assigns the date and monotonic entry number `#n`; each entry consists solely of a single-line `title` and Markdown `body`.

All other valid relative paths (e.g., `context.md`, `phase4/notes.md`, `phase4/inputs/C1.png`) are **free docs**: no server-imposed template or heading schema. First-class guardrails apply strictly at the Case root (and forbid binary writes to root first-class files); nested paths like `archive/index.md` behave as regular free docs.

---

## 2. Core Write-Gate Invariants

All writes pass through a single write gate enforcing **4 universal invariants** across every storage backend:

- **`INV-1` Optimistic Concurrency (Revision CAS)**: Updating Case metadata, or updating/editing/deleting an existing file, requires `expected_revision`. A mismatch is rejected with `REVISION_CONFLICT` (including the current `revision`). Appending to `golden-order.md` or `history.md` atomically allocates the next entry number without `expected_revision`.
- **`INV-2` Full Version Snapshots (Versioning)**: Before every update, append, or delete, the server atomically stores a snapshot of the previous state so any prior version can be read via `at_revision`. Deleting a free doc hides it from default listings while keeping its prior snapshots readable by `at_revision` (cross-deletion revision continuity on recreate is not required).
- **`INV-3` Work Case First-Class Protection**: `golden-order.md` and `history.md` reject any non-append write/edit/delete (`APPEND_ONLY`); `index.md` rejects deletion (`PROTECTED_FILE`) and emits an `INDEX_TOO_LARGE` soft warning above `8 KiB`.
- **`INV-4` Explicit Archive & Activity Timestamps**: Writing, appending, or deleting files refreshes the owning Case's `updated_at`, but **never** implicitly clears `archived: true`; `archived` changes only via explicit Case metadata updates.

---

## 3. Optional Deployment Profile: Multi-Tenant & Auth

Single-user local deployments (such as a single-file SQLite server or local directory daemon) are fully conformant by implementing Sections 1–2 alone. Shared team or hosted deployments may optionally enable:

- **Tenant Isolation**: Every read, list, search, and write is strictly scoped to the credential's `tenant`; cross-tenant data is invisible and unwritable.
- **Verified Attribution**: Derive `actor` from authenticated credentials for `created_by` / `updated_by`.
- **Read-Only Credential Isolation**: Read-only credentials expose only the 3 read tools (`folio_list`, `folio_search`, `folio_read`) in MCP `tools/list`, and reject any write call with `FORBIDDEN`.

See **[spec/mcp.en.md](./mcp.en.md)** for the agent-facing MCP tool surface, error codes, and black-box conformance checklist.

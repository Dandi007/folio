[简体中文](./0008-virtual-paths-and-s3-binary-files.md) | **English**

# ADR-0008: S3-Style Virtual Relative Paths and S3-Compatible Binary Files

- **Status**: Accepted (Amends [ADR-0004](./0004-flat-case-and-llm-ergonomic-edits.en.md))
- **Date**: 2026-12-18

## Context

As Folio serves as the single source of truth for research outputs, experimental artifacts, and archived collections, two v1 constraints became bottlenecks:
1. **Strict single-level filenames** cannot preserve natural relative structure (such as `phase4/inputs/C1.png` or `archive/2025/report.md`), forcing artificial flattening and breaking relative links.
2. **Text-only storage** leaves images, PDFs, recordings, and archives stranded on local filesystems outside Folio's write gate.

At the same time, we want to preserve ADR-0004's core strengths: **no directory-tree entities or recursive traversal tax**, **a stable 10-tool MCP surface**, and **zero base64 binary payloads over MCP JSON-RPC**.

## Decision

1. **S3-Style Virtual Relative Paths (Amends ADR-0004)**
   - `filename` accepts `/`-delimited relative POSIX paths (total length `1–512`, each segment `1–255`), rejecting leading/trailing `/`, empty `//` segments, `.` / `..`, `\`, and control characters.
   - No `directories` table and no `mkdir`/`rmdir`/`mvdir`; `folio_list(case_id, prefix?)` stays flat in one shot with optional literal `prefix` filtering.
   - First-class citizens (`index.md`, `golden-order.md`, `history.md`) remain anchored at the Case root; nested paths like `sub/index.md` are regular free docs.
2. **S3-Compatible Binary Files via Streaming Folio HTTP Endpoints**
   - Wire `@dandi007/vellum` v0.2.0 `S3BlobStore` (configurable `forcePathStyle` for self-hosted RustFS/MinIO and cloud S3-compatible providers) with tenant-scoped content-addressed keys `<tenant>/sha256/<h[0:2]>/<h[2:4]>/<h>`.
   - Stream raw bytes through Folio HTTP endpoints reusing Bearer token authentication:
     - `PUT /v1/cases/:case_id/files/<path>[?expected_revision=N]` (also accepts `If-Match` and `Content-Type`, default `100 MiB` cap);
     - `GET /v1/cases/:case_id/files/<path>[?at_revision=N]` (streams bytes with `ETag`, `X-Folio-Revision`, `X-Folio-Sha256`; also serves raw UTF-8 bytes for text files);
     - `DELETE /v1/cases/:case_id/files/<path>?expected_revision=N`.
   - Keep the 10-tool MCP surface unchanged: `folio_list` exposes `content_kind / mime_type / sha256`; `folio_read` returns structured metadata and `download_path` for binary files; `folio_search` matches binary files by filename/title; `folio_write_doc` / `folio_edit_doc` refuse cross-kind text-over-binary mutation.
   - Provide `folio-cli asset put/get` (streaming HTTP client with SHA-256 verification) and `folio-cli gc-blobs --offline` (restricts deletion strictly to `<tenant>/sha256/<h[0:2]>/<h[2:4]>/<h>` managed keys with valid timestamps and re-checks live DB references before each delete).
   - When S3 is unconfigured or unavailable, only binary operations return `STORAGE_UNAVAILABLE` (HTTP `503`); all text operations continue unaffected.

## Consequences

- Existing flat Cases, Memory Cards, first-class guardrails, and the 10-tool MCP contract remain 100% backward compatible.
- Binary assets inherit Folio's multi-tenant isolation, read-only scopes, revision CAS, and `at_revision` snapshots without exposing S3 credentials to clients.

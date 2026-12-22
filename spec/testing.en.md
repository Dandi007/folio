[简体中文](./testing.md) | **English**

# Folio End-to-End Testing & Verification Specification (v1)

> This specification defines Folio's pure-Docker black-box E2E testing architecture, anti-reward-hacking discipline, tiered verification model, and black-box wire/CLI contracts.
> Goal: **build an independent verification moat outside the implementation**—so regardless of who writes or iterates on the code (human or AI agent), in any language or storage backend, passing this suite proves conformance to the [Data Model & Write-Gate Contract](./engine.en.md) and [MCP Tool Specification](./mcp.en.md) (see [ADR-0007](../adr/0007-docker-blackbox-e2e-and-stateful-verification.en.md)).

---

## 1. Five Verification Principles

1. **Real End-to-End First—Never Substitute White-Box Unit Tests**: Core acceptance runs through real MCP protocol clients (`@modelcontextprotocol/sdk`), real HTTP endpoints, real persistent volumes, and the actual production container image—not in-memory mocks or internal function calls.
2. **Physical Black-Box Separation Against Reward Hacking**:
   - The E2E suite lives in a standalone package with **zero imports from server source code**.
   - Implementation PRs are **forbidden from deleting, skipping, or weakening existing E2E assertions** to get a green build; assertions change only after explicit human approval of a contract update (synced in `spec/` and a new ADR).
3. **Ephemeral Pure-Docker Isolation & Parallel Safety**:
   - Each run spawns a uniquely named Compose project (`folio-e2e-<run_id>`), an `internal: true` isolated network, and ephemeral named volumes with **no published host ports**, enabling multiple parallel agent worktrees without collision.
   - A `trap` handler unconditionally tears down all containers, networks, volumes, and temporary images on exit—leaving zero host residue.
4. **Independent Evidence & Fail-Closed**: A 200 OK or success payload from the server under test is never sufficient proof on its own; assertions cross-verify from independent read paths (e.g., after deletion verify `list`, `read`, `search`, and `at_revision`; for token security, scan raw database file bytes directly to confirm zero plaintext leakage).
5. **Agent-Legible Failure Diagnostics**: On failure, server container logs, failing scenarios, and minimal shrunk reproducers are written to an isolated diagnostics directory so coding agents can diagnose and self-correct directly.

---

## 2. Pure-Docker Isolated Topology

```text
Isolated Network: folio-e2e-<run_id> (internal: true, no published host ports)
├── folio-server container (actual production Dockerfile image)
│   ├── Streamable HTTP MCP endpoint (:8080/mcp) + health check (:8080/healthz)
│   ├── Persistent named volume (/data/folio.db, WAL + FTS5)
│   └── In-container admin CLI (token issue/revoke, docstore migration, index rebuild)
└── e2e-runner container (pure black-box client, zero server source code)
    ├── HTTP mode: connects to folio-server:8080/mcp over internal network (Bearer Token)
    └── stdio mode: spawns compiled binary `--stdio --db <tmp>` to verify local equivalence
```

> Optional proxy or registry settings are forwarded only during `docker build`; runtime test containers always stay inside the `internal: true` air-gapped network and can never touch external services or production databases.

---

## 3. Tiered Verification Model (Tier 1 / Tier 2 / Offline Holdout)

To balance deterministic daily CI with real-world production confidence, verification is split into three distinct tiers:

| Tier | Trigger | Determinism / Cost | What It Verifies |
|---|---|---|---|
| **Tier 1 (Required PR Gate)** | Every implementation PR & main CI | 100% deterministic, pure Docker, zero LLM cost | 8 E2E scenario suites + black-box stateful model-based testing + targeted mutation checks + HTTP/stdio equivalence |
| **Tier 2 (Real Agent Smoke)** | On demand when changing MCP tools, `initialize` instructions, or `ckpt` Skill | Real lightweight LLM in isolated container | Confirms tool names, error messages, and `ckpt` Skill feel natural to real models without causing misuse |
| **Offline Holdout Gate** | Before production release or live `docstore` cutover | 100% deterministic, pure Docker, hidden from coding agents | Runs end-to-end migration, byte-level parity, Chinese search, and ledger continuation against real historical production exports unseen during coding |

---

## 4. Tier 1 Detailed Verification Matrix

### 4.1 Scenario E2E Suites (8 Real End-to-End Modules)

| Suite | Core Paths & Mandatory Edge Cases |
|---|---|
| **01. Full Lifecycle CRUD** | `folio_create_case` scaffolding & lowercase deduplicated `tags`; `folio_update_case` increments Case `revision` independently of `index.md`; creating an existing free doc without `expected_revision` returns `REVISION_CONFLICT`; chained no-reread `folio_edit_doc` using write receipts; atomic multi-edit rollback on partial failure; `EDIT_AMBIGUOUS` exact 1-based line numbers (including multiline matches); large-file truncation (400 lines / 32 KiB + `has_more`) and line-range continuation; `at_revision` snapshots (including post-delete reads and recreate); empty files, Emoji, and CRLF boundaries. |
| **02. First-Class Guardrails & Input Validation** | `index.md` exact **`8192` UTF-8 bytes (multi-byte CJK) without warning vs. `8193` bytes succeeding with `INDEX_TOO_LARGE`**; deleting `index.md` returns `PROTECTED_FILE`; `golden-order.md` auto-numbering `#1/#2/#3` and `supersedes` validation (`SUPERSEDES_NOT_FOUND`); `history.md` auto-numbering `#1/#2`; `write / edit / delete` on either ledger returns `APPEND_ONLY`; illegal filenames (`/`, `\`, `.`, `..`, control chars, empty, >255 chars), invalid titles, and files over `1 MiB` return `INVALID_INPUT`. |
| **03. Listing, Explicit Archiving & Multilingual Search** | `folio_list` hides archived Cases by default, sorts strictly by `updated_at` desc, filters by `include_archived`, `updated_since`, case-insensitive `tag`, and paginates via `limit + cursor` without duplicates or drops; `INV-4` (file writes/appends/deletes refresh `updated_at` without clearing `archived: true`); `folio_search` spans all 4 file kinds with exact 1-based `line` numbers, handles **1–2 char Chinese terms**, ≥3 char Chinese/English terms, and FTS special characters (`C++`, `"quote"`, `AND`, `*`) without crashing, stays in sync on update/delete, and excludes archived Cases by default.  Verify discovery before pagination, sibling preservation, null deletion, array replacement and stale revision rejection over HTTP and MCP. |
| **04. Multi-Client Concurrency & CAS** | ≥10 independent clients racing on the same `expected_revision` for a file write or `folio_update_case` → **strictly 1 winner + N-1 `REVISION_CONFLICT`**; ≥16 concurrent clients appending to `golden-order.md` and `history.md` → all succeed with **strictly contiguous `#1..#N` numbers** (no duplicates or gaps); concurrent writes to distinct free docs in the same Case all succeed without blocking. |
| **05. Multi-Tenant Zero-Leak & Auth Security** | Missing/malformed/unknown/expired/revoked Bearer tokens return HTTP `401`; raw DB file (`.db` / `-wal` / `-shm`) byte scan asserts **zero plaintext tokens**; cross-tenant isolation (`folio_list`, `folio_search`, and direct calls to all 10 tools with another tenant's real `case_id` are rejected with zero mutation); read-only credentials expose only 3 read tools in `tools/list` and receive `FORBIDDEN` on all 7 write tools; multi-actor attribution records accurate `created_by / updated_by` and snapshot ownership. |
| **06. Protocol Robustness & Agent Handoff** | Unauthenticated `/healthz`; `initialize` instructions reference `index.md`; malformed JSON / missing / invalid arguments return clean errors without crashing; simulated Agent A creates Case → writes research → adds Golden Order → runs `ckpt` (History + `index.md`) → cold-start Agent B resumes solely via progressive disclosure and advances the Case. |
| **07. Real Container Restart Persistence** | Writes Cases, multi-revision docs, ledger `#1..#2`, and revokes a token → orchestrator runs **`docker compose restart folio-server`** → waits for healthy → verifies latest content, `at_revision=1` snapshots, Chinese FTS search, revoked token still returning `401`, and subsequent ledger appends strictly continuing at `#3`. |
| **08. `docstore` Full-Fidelity Migration** | Realistic fixture covering multi-tenancy, original `wf-*` IDs, 4-state `status` mapping (`archived + completed -> true`, `active + paused -> false`), nested `/` paths with flat-name collisions, >8 KiB historical `Index`, existing `#1..#7` ledgers, and historical timestamps → verifies `--dry-run` writes nothing → real run & idempotent second pass → asserts exact count & SHA-256 byte parity, preserved IDs & timestamps, tenant isolation, Chinese search hits, and ledger continuation at `#8` / `#4`. |

> **Dual-Transport Equivalence**: Single-user `--stdio` mode runs suites `01`–`04` and `06` inside the isolated container (including multi-process concurrent writes sharing one SQLite WAL file) to prove 100% behavioral parity with HTTP mode.

### 4.2 Black-Box Stateful Model-Based Testing (Stateful PBT)

Fixed examples cannot anticipate every interleaved state transition. Tier 1 includes a black-box stateful property-based test layer (e.g., `fast-check` Commands in TypeScript):

- Maintain a tiny in-memory Reference Oracle (`Map<caseId, CaseModel>`) encoding ideal `Case`, `File`, revision, snapshot, archive, and ledger-numbering semantics;
- Generate **50–200 randomized interleaved commands** (create, update metadata, write/edit/delete free docs, edit `index.md`, append ledgers, read `at_revision`, archive, list, search), executing each step against both the real Docker `folio-server` and the in-memory oracle and asserting equivalence at every step;
- On any divergence, the runner automatically **shrinks** the failing trace to a minimal 2–4 step reproducer—catching subtle state-machine bugs that AI implementations often hide.


### 4.3 Targeted Mutation Checks

To eliminate the "green-build illusion" where weak assertions miss regressions, critical write-gate and security paths undergo targeted mutation checks (e.g., Stryker on write-gate/auth modules or automated fault injection), requiring Tier 1 E2E to **kill 100% of targeted mutants**:

1. **CAS check (`INV-1`)**: break `expected_revision` comparison;
2. **First-class guardrails (`INV-3`)**: allow overwriting `golden-order.md` / `history.md`, allow deleting `index.md`, or shift the `8192`-byte warning threshold by 1 byte;
3. **Explicit archive (`INV-4`)**: implicitly clear `archived` on file write;
4. **Tenant & read-only isolation**: drop `tenant` predicate in queries/FTS search, or bypass read-only `scope` enforcement.

---

## 5. Black-Box Wire & CLI Contracts (Portable Across Implementations)

Any server implementation wishing to run the Folio black-box E2E suite adheres to these minimal wire and CLI contracts:

### 5.1 MCP Tool Response Shape
- **Success**: `isError: false`, `content[0].text` contains JSON-serialized payload (optionally mirrored in `structuredContent`); soft guardrails attach `warnings: [{ code, message }]`.
- **Business Error**: `isError: true`, `content[0].text` contains JSON `{ code, message, details? }`:
  - `REVISION_CONFLICT` includes `current_revision` at top level or inside `details`;
  - `EDIT_AMBIGUOUS` includes 1-based `matching_lines: number[]` at top level or inside `details`.

### 5.2 Admin & Migration CLI Contract
Implementations enabling multi-tenancy and `docstore` migration expose JSON-emitting CLI commands inside the container:

- `token issue --db <path> --tenant <t> --actor <a> --scope <read|write> [--ttl <dur>] [--label <l>] --json` → `{ id, token, tenant, actor, scope, expires_at }`
- `token revoke --db <path> --id <token_id> --json` → `{ id, revoked: true }`
- `token list --db <path> [--tenant <t>] --json` → `{ tokens: [...] }` (never outputs plaintext `token`)
- `migrate-docstore --db <path> --input <export.json> [--dry-run] --json` → `{ dry_run, cases_imported, cases_skipped, files_imported, path_mappings: [{ case_id, old_path, new_filename }] }`
- `rebuild-index --db <path> --json` → `{ ok: true, indexed_files }`

---

## 6. Tier 2 (Real Agent Smoke) & Offline Holdout Gate

### 6.1 Tier 2: Real Agent + `ckpt` Skill Behavioral Smoke
- **Excluded from required PR gates** so LLM variance never flakes CI; triggered on demand before releases or when modifying [spec/mcp.en.md](./mcp.en.md) / [spec/skill.en.md](./skill.en.md).
- Launches a real `folio-server` and a lightweight agent equipped with the `ckpt` Skill in an isolated container through a multi-turn journey (create Case → research → human correction → `ckpt` → cold-start handoff to a second agent), verifying tool calls and persisted artifacts adhere to the four daily habits.

### 6.2 Offline Holdout: Full Production Migration Gate
- Before cutting over live Work Folders, run a one-shot migration inside an isolated Docker container against a **real full export of live historical data** (kept outside the repository and invisible to coding agents during implementation);
- Pass criteria: 100% tenant/Case/file count conservation, byte-exact SHA-256 content match, conflict-free flat mapping for all nested paths, preserved timestamps and original `wf-*` IDs, verified Chinese search hits across sampled docs and ledgers, and strict `#(max+1)` numbering when appending to migrated ledgers.

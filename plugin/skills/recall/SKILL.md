---
name: "recall"
description: "Folio read-only skill: retrieve Memory Cards (m-*), Work Cases (c-*), and session history (cocomem L0 / claude-mem L1) with citations, resume Cases, brief live-verified status, or synthesize multi-round discussions. Never mutates records or queries Wiki unasked."
---

# Folio `recall` (Read-Only Retrieval, Resume & Status Brief)

For an unfamiliar Case, call `folio_list(case_id)` first. Read existing files by name. An empty file list is valid. Apply the Work workflow below only to Work Cases with protected cover and append-only ledgers. Never create a missing cover or ledger implicitly.

Strictly **read-only**. Routes recall queries cleanly without scanning every backend blindly.

- **Resuming a Case, briefing current progress/blockers, or synthesizing multi-round discussions for review**: read [references/report.md](references/report.md) for live verification and output structure.

## Source Routing

| Question | Primary Source | How to Query |
|---|---|---|
| Stable facts, preferences, env topology, conventions, incident root causes | **Folio Memory Cards** (`m-*`) | `folio_search(q=..., kind="memory")`, `folio_list(kind="memory")`, `folio_read(case_id="m-...")` |
| Task goals, progress, human Golden Orders, decisions, next steps | **Folio Work Cases** (`c-*`) | `folio_search(q=..., kind="case")`, `folio_list(kind="case")`, `folio_read(case_id="c-...")` |
| Unsure whether fact or work record | **Folio Unified Search** | `folio_search(q=..., kind="all")` (pass `include_archived=true` for older history) |
| Cross-session summaries / observations (optional L1) | **claude-mem** (`mcp-search`) | `search` -> `timeline` -> `get_observations` / `get_tool_uses` |
| Exact dialogue quotes or raw tool outputs (L0 truth) | **`cocomem` (L0)** / native transcripts | `cocomem` MCP/CLI (`search` -> `read --raw` / `query`); fallback `t3_thread_read` or local transcript |

Wiki remains independent — do not call Wiki tools unless the user explicitly asks to query Wiki.

## Retrieval Protocol

1. **Target first, read selectively**:
   - If an ID (`m-*` or `c-*`) is known, read it directly via `folio_read(case_id=...)`.
   - Otherwise search first (`folio_search`), then read only relevant hits (for Work Cases, read `index.md` first and use `start_line`/`end_line` for free docs).
   - Retry with `include_archived: true` for historical or retired records.
2. **Cite real evidence**:
   - Report exact IDs (`m-*` / `c-*`), filenames, revisions (when relevant), and timestamps actually read.
   - Distinguish current verified facts, archived records, and inferences; surface conflicting records with dates rather than silently picking one.
3. **Never fabricate or mutate**:
   - State exact search scope and gaps when nothing matches.
   - Never modify cards/Cases or append history from `recall`; hand off any write or newly aligned human constraint to `folio:ckpt`.

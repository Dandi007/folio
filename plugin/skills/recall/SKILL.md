---
name: recall
description: Read-only retrieval across Folio Memory Cards (m-*), Folio Work Cases (c-*), claude-mem cross-session history, and session-engine raw transcripts with real source citations. Use for "what did we decide", "where did we leave off", "how did we fix this last time", or "find the exact quote/output". Does not query Wiki unless explicitly asked and never modifies records.
---

# Folio Recall — Unified Read-Only Memory & History Retrieval

This skill is strictly **read-only**. It routes recall queries to the right source without scanning every system blindly.

## Source Routing

| Question | Primary Source | How to Query |
|---|---|---|
| Stable facts, preferences, env topology, conventions, incident root causes | **Folio Memory Cards** (`m-*`) | `folio_search(q=..., kind="memory")`, `folio_list(kind="memory")`, `folio_read(case_id="m-...")` |
| Task goals, progress, human Golden Orders, decisions, next steps | **Folio Work Cases** (`c-*`) | `folio_search(q=..., kind="case")`, `folio_list(kind="case")`, `folio_read(case_id="c-...")` |
| Unsure whether fact or work record | **Folio Unified Search** | `folio_search(q=..., kind="all")` (also pass `include_archived=true` if searching older history) |
| Cross-session attempts, "what did we try last session" | **claude-mem** (`mcp-search`) | `search` → `timeline` → `get_observations` / `get_tool_uses` |
| Exact dialogue quotes, raw session events, command stdout/stderr | **session-engine** | `list_sessions` → `list_events` → `get_event_content` |

Wiki remains independent — do not call Wiki tools unless the user explicitly asks to query Wiki.

## Retrieval Protocol

1. **Target first, read selectively**:
   - If an ID (`m-*` or `c-*`) is already known, read it directly via `folio_read(case_id=...)`.
   - Otherwise search first (`folio_search`), then read only the relevant hits (for large Folio Case files, read `index.md` first and use `start_line`/`end_line` for free docs).
   - If searching historical work or retired facts, retry with `include_archived: true`.
2. **Cite real evidence**:
   - Report the exact IDs (`m-*` / `c-*`), filenames, revision numbers (when relevant), and timestamps actually read.
   - Distinguish current verified facts, archived historical records, and inferences. If two records conflict, surface both with dates/evidence instead of silently picking the newest timestamp.
3. **Never fabricate or mutate**:
   - If a backend is unavailable or returns no hits, state the exact scope searched and the evidence gap.
   - Do not modify cards/Cases, append history, or auto-resume execution. If the user asks to resume a Case, hand off to `folio:report` or `folio:ckpt`; if they ask to update a fact, hand off to `folio:remember`.

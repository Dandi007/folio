---
name: "report"
description: "Folio read-only Resume, Status Report, and Discussion Synthesis skill. Use when resuming or picking up an existing Case, briefing current progress, evidence, and blockers, or synthesizing multi-round discussions for human review."
---

# Folio `report` (Resume / Status Brief / Review Synthesis)

Use `report` to recover context from a Folio **Case**, verify key claims against reality, and present a clear status brief or review synthesis—without mutating the Case.

## 1. Progressive Read-Only Inspection

1. **Locate the Case**: If `case_id` is unknown, find it with `folio_search` or `folio_list` (pass `include_archived: true` when looking up older or closed work).
2. **Read the cover first**: Call `folio_read(case_id)` to read the one-page `index.md`, and call `folio_list(case_id)` when you need Case metadata (`title`, `archived`, `tags`, `updated_at`) or the flat file inventory.
3. **Selectively load constraints and evidence**:
   - Read `golden-order.md` whenever assessing goal alignment, trade-offs, delivery quality, or preparing to continue execution.
   - Use `folio_search(q, case_id)` + `folio_read(case_id, filename, start_line, end_line)` to read only the sections needed for the current question—never dump the entire Case into context by default.
   - Search `history.md` only when tracing why something changed or checking superseded context.
   - Respect `has_more: true`: paginate with `start_line` / `end_line` if a needed document is truncated; never treat a truncated slice as complete.
4. **Stay strictly read-only**: Never write back or touch a Case just because you read it (writes pollute `updated_at` recency ordering). Reading an archived Case must never unarchive or revive it.

## 2. Verify Load-Bearing Claims Against Reality

Folio records are high-signal clues, not guaranteed live state:

- Whenever a conclusion depends on live status ("running", "merged", "deployed", "blocked", "passing"), check the actual environment (PRs, processes, APIs, files) if accessible.
- If live verification is unavailable, cite the Case/file `updated_at` timestamp and label the claim explicitly as **unverified**.
- If reality contradicts `index.md`, call out the discrepancy explicitly—never silently repeat stale Case text as current truth.
- When reporting delivery quality or completion, compare actual outcomes against `golden-order.md` constraints and surface any gaps.

## 3. Two Output Modes

### A. Resume / Status Brief ("resume this", "where are we?", "catch me up")

- Start with 1–2 sentences explaining what the effort is and why it exists, followed by the overall state.
- For multi-track efforts, organize by human-meaningful workstreams (**Done**, **In Progress**, **Blocked**, **Not Started**) backed by concrete evidence (PRs, verified outputs, key paths). Avoid raw dumps of internal filenames unless needed for verification.
- Clearly state what is missing, what happens next, and—only where human judgment is genuinely required—2–3 concrete options with a clear recommendation (do not re-ask approval for already-authorized steps).
- When the user is resuming to continue work, transition directly into executing the next step rather than stopping at "context loaded."

### B. Multi-Round Discussion Synthesis ("synthesize our discussion for review")

- Connect aligned human intent (`golden-order.md`), verified background facts (`context.md` / free docs), agent analysis and recommendations, open gaps, and proposed next steps into a single coherent review brief—never a turn-by-turn chat replay.
- Explicitly separate **Confirmed Human Decisions**, **Verified Observations**, and **Agent Recommendations / Open Questions**. Saving or reviewing a draft does not imply the human adopted every recommendation.
- Deliver directly in the conversation by default; write to external destinations (Wiki, docs, PR comments) only when requested.

## 4. Handoff to `ckpt`

Pure reporting never mutates the Case. If the user simultaneously asks to save/hand over, or if new human goals, trade-offs, corrections, or quality criteria emerge during the conversation, invoke **`ckpt`** to record them—do not improvise a parallel write workflow here.

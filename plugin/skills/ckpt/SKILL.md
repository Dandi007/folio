---
name: "ckpt"
description: "Folio write-side skill: open/checkpoint/handover/close Cases (c-*), capture human Golden Orders, update Memory Cards (m-*), and curate bloated or duplicate Cases."
---

# Folio `ckpt` (Write: Checkpoint / Handover / Remember / Curate)

Use `ckpt` for all Folio writes:
- **Memory Cards (`kind="memory"`, `m-*`)**: when recording or updating verifiable recurring facts ("remember this", addresses, conventions, root causes), read [references/remember.md](references/remember.md) and follow it.
- **Case Curation / Hygiene**: when slimming oversized `index.md` (> 8 KiB), merging duplicate Cases, or auditing stale Active Cases, read [references/curate.md](references/curate.md) and follow it.
- **Work Cases (`kind="case"`, `c-*`)**: follow the workflow below to externalize active context so any human or agent can resume immediately without reading chat history.

## 1. Locate or Create the Case

1. **Check before creating**: Call `folio_list` or `folio_search` to confirm whether a Case already exists for this effort. Reuse existing Cases; never open a Case for one-off chat, smoke tests, or an unbounded catch-all team stream.
2. **Create cleanly**: When starting a new sustained effort, call `folio_create_case(title, index_body?, tags?)` with a clear, self-explanatory `title` and 2–5 concise lowercase `tags`.
3. **Inspect selectively**: When resuming an existing Case, start with `folio_read(case_id)` to read the one-page `index.md`, use `folio_list(case_id)` to inspect Case metadata (`revision`, `archived`, `tags`) and the flat file list, and read `golden-order.md` plus targeted line ranges via `folio_search` + `folio_read(case_id, filename, start_line, end_line)`. Never dump the entire Case into context by default.

## 2. Mid-Session Rule: Capture `Golden Order` Immediately

Do not wait until session end to record human decisions:

- Whenever the human clarifies goals, makes a trade-off, vetoes an option, corrects direction, sets quality criteria, or changes scope, call `folio_add_golden_order` **in that same turn**. If a constraint affects your next action, record it and adjust before acting.
- Provide a crisp single-line `title`, key verbatim `quote`, verifiable `source` provenance (session/message ID, timestamp, or doc pointer—mark missing IDs explicitly and never fabricate provenance), and aligned `points`.
- Record only distilled, aligned human intent—never dump raw chat or one-off operational directives, never generalize a single local choice into a universal rule, and never disguise agent inferences or open questions as human decisions.
- When the human reverses or refines an earlier decision, append a new entry with `supersedes: [old_entry_ids]`—never attempt to edit `golden-order.md`. If old and new constraints conflict ambiguously, clarify before executing affected actions.

## 3. Four-Step Handover Flow

Execute in order when advancing a milestone, switching sessions, or handing off:

1. **Flush human intent (`golden-order.md`)**
   - Append any newly aligned human goals, constraints, red lines, trade-offs, or corrections not already captured mid-session via `folio_add_golden_order`.

2. **Log the process ledger (`history.md`)**
   - Call `folio_append_history` to append a numbered chunk summarizing milestone progress, verified evidence, and superseded approaches or removed drafts sunk out of final-state docs.
   - `history.md` is your audit trail so final-state docs stay lean; search it via `folio_search` only when tracing provenance.

3. **Update authoritative free docs**
   - Keep every topic file (e.g., `context.md`, `design.md`, `findings.md`) in the **latest, most accurate final state** for its topic. Never stack "Previously X / Latest: now Y" correction history inside free docs—sink superseded context into `history.md`.
   - **Prefer `folio_edit_doc`** for targeted updates to existing files; use `folio_write_doc` only for creating new files or full structural rewrites.
   - Only delete obsolete free docs via `folio_delete_doc` within authorized scope, after logging the removal in `history.md` (prior snapshots remain readable via `at_revision`).

4. **Refresh the one-page cover (`index.md`)**
   - Update `index.md` to final state via `folio_edit_doc` or `folio_write_doc` so any newcomer can orient in seconds. Cover: **Goal**, **Current Status**, **Key Constraints / Decision Pointers** (point to `golden-order.md #n` rather than copying entries verbatim), **Open Questions & Agent Inferences** (clearly separated from human decisions), **Next Steps**, and **File Directory** (exact flat filenames matching `folio_list(case_id)` with a one-line purpose each). See [references/index-example.md](references/index-example.md) for a concise layout.
   - Keep `index.md` strictly to one page (≤ 8 KiB). If the server returns `INDEX_TOO_LARGE`, move detailed tables or notes into free docs and keep only pointers in `index.md`.

## 4. Closing / Archiving a Case

When an effort is completed, cancelled, or paused indefinitely:

1. Complete the final-state `index.md` (clearly stating the closed/paused state and final deliverables) and append a closing summary to `history.md`.
2. Obtain the Case's current metadata `revision` from `folio_list(case_id)` (independent of `index.md`'s file revision) and explicitly archive via `folio_update_case(case_id, expected_revision, archived: true)` (updating `title` / `tags` if needed).
3. Remember `INV-4`: writing files inside an archived Case refreshes `updated_at` without unarchiving it; reopening requires an explicit `folio_update_case(..., archived: false)`.

## 5. Safe Editing, Verification & Error Recovery

- **Chained edits without re-reading**: Reuse the `revision` returned in write/edit receipts for consecutive edits on the same file.
- **Truncation safety**: `folio_read` caps each response at 400 lines / 32 KiB (`has_more: true`). Always paginate with `start_line` / `end_line` to read the complete file before any full-file `folio_write_doc` replacement—never overwrite a file from a truncated slice.
- **No empty checkpoints**: If no new progress, evidence, or decisions occurred (pure read-only inspection), do not write a no-op update just to record "read it"—unnecessary writes pollute `updated_at` recency ordering.
- **Pre-delivery verification**: Before declaring a milestone or delivery complete, check actual results against `golden-order.md` constraints and report any unmet gaps honestly—recording or reading a constraint is not fulfilling it.
- **Error self-recovery**:
  - `REVISION_CONFLICT`: Re-read the latest file via `folio_read` (or Case metadata via `folio_list(case_id)`), merge concurrent changes without silently dropping them, and retry.
  - `EDIT_AMBIGUOUS`: Use the returned matching line numbers to include enough surrounding context lines and retry—no full re-read needed.
  - `SUPERSEDES_NOT_FOUND`: Read `golden-order.md` to confirm existing `#n` entry numbers before retrying.
- **Post-write receipt**: After saving, briefly report `case_id`, modified files with their new `revision`s, any appended `#n` ledger numbers, and archive status if changed.

## 6. Anti-Pattern Red Lines

- Never try to write nested paths containing `/` (Cases are flat single-level folders).
- Never use a Case as an automation or agent scratchpad: do not store raw prompts, intermediate `draft-*` iterations, `.jsonl` / `.log` traces, loop state dumps, entire codebases, or large binaries inside a Case. Record external URLs, repo paths, PR links, and concise summaries inline in Markdown.
- Keep system boundaries clear: a Case is the shared working archive for one effort—durable cross-project knowledge belongs in a Wiki/docs repo, and private cross-task user preferences belong in Memory.
- Never claim `ckpt` is done after updating only a free doc without refreshing `index.md`.

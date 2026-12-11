---
name: "ckpt"
description: "Folio core Checkpoint / Handover skill. Use when advancing a milestone, switching sessions, handing off to another collaborator, or recording aligned human constraints and progress into a Folio Case."
---

# Folio `ckpt` (Checkpoint / Handover)

Use `ckpt` to externalize everything worth keeping from active context into the owning Folio **Case**, so any human or agent can resume immediately without reading chat history.

## 1. Locate or Create the Case

1. Before creating a new Case, call `folio_list` or `folio_search` to check whether a Case already exists for this effort. Reuse existing Cases; never open a Case for one-off chat or an unbounded catch-all team stream.
2. When resuming an existing Case, start with `folio_read(case_id)` to read the one-page `index.md` (and `golden-order.md` as needed). Use `folio_search` + `folio_read(case_id, filename, start_line, end_line)` for selective progressive disclosure—never dump the entire Case into context by default.

## 2. Four-Step Handover Flow

Execute in order when checkpointing or handing off:

1. **Capture human intent (`golden-order.md`)**
   - Distill newly aligned human goals, constraints, red lines, trade-offs, and corrections (never dump casual chat or one-off operational commands).
   - Call `folio_add_golden_order` with a crisp single-line `title`, verbatim `quote`, `source` provenance, and aligned `points`.
   - When the human reverses or refines an earlier decision, append a new entry with `supersedes: [old_entry_ids]`—never attempt to edit `golden-order.md`.
   - Keep agent inferences, hypotheses, and open questions in `index.md` or free docs; never disguise speculation as human decisions.

2. **Log the process ledger (`history.md`)**
   - Call `folio_append_history` to record a numbered chunk summarizing milestone progress, verified evidence, and superseded approaches removed from final-state docs.
   - `history.md` is your audit trail so final-state docs stay lean; you do not need to read it routinely—search it via `folio_search` only when tracing provenance.

3. **Update authoritative free docs**
   - Use `folio_write_doc` (create/replace) or `folio_edit_doc` (targeted edits) to update topic files (e.g., `context.md`, `design.md`, `findings.md`) so **every free doc holds the latest, most accurate final state** for its topic.
   - Never stack "Previously X / Latest: now Y" correction history inside free docs; sink superseded context into `history.md`.
   - Reuse the `revision` returned by write/edit receipts for chained edits without re-reading the file; re-read only on `REVISION_CONFLICT`.

4. **Refresh the one-page cover (`index.md`)**
   - Update `index.md` to final state via `folio_write_doc` or `folio_edit_doc` covering Goal, Current Status, Next Steps, Open Questions, and a concise file directory.
   - Keep `index.md` strictly to one page. If the server returns an `INDEX_TOO_LARGE` warning (> 8 KiB), move detailed tables/notes into free docs and keep only pointers in `index.md`.

## 3. Anti-Pattern Red Lines

- Never try to write nested paths containing `/` (Cases are flat single-level folders).
- Never copy entire codebases or large raw logs/binaries into a Case; store external URLs, paths, PR links, and summaries inline in Markdown.
- Never claim `ckpt` is done after only updating a free doc without refreshing `index.md`.
- Never silently drop concurrent changes on `REVISION_CONFLICT`: re-read, merge both changes, and retry.

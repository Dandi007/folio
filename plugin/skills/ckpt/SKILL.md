---
name: "ckpt"
description: "Folio write-side skill: open/checkpoint/handover/close Cases (c-*), capture human Golden Orders, update Memory Cards (m-*), and curate bloated or duplicate Cases."
---

# Folio `ckpt` (Write: Checkpoint / Handover / Remember / Curate)

For an unfamiliar Case, call `folio_list(case_id)` first. Read existing files by name. An empty file list is valid. Apply the Work workflow below only to Work Cases with protected cover and append-only ledgers. Never create a missing cover or ledger implicitly.

Inspect `fixed_files` and each file’s `rule` via `folio_list(case_id)` before adding or deleting files. Template names indicate origin only. Use `metadata_patch` for partial changes. Use `metadata` on update only for full replacement.

Use `ckpt` for all Folio writes:
- **Memory Cards (`kind="memory"`, `m-*`)**: for verifiable recurring facts, read [references/remember.md](references/remember.md).
- **Case Curation / Hygiene**: for slimming oversized `index.md`, merging duplicates, or auditing stale Cases, read [references/curate.md](references/curate.md).
- **Work Cases (`kind="case"`, `c-*`)**: externalize active context so any human or agent can resume immediately without reading raw chat history. Keep boundaries clean: Cases are shared per-effort working archives, durable cross-project knowledge belongs in Wiki, and recurring user/env facts belong in Memory Cards.

## Core Invariants (Non-Negotiable)

1. **Human Intent Isolation (`golden-order.md`, append-only, same-turn)**
   - Whenever the human states/clarifies goals, constraints, trade-offs, vetoes, or scope changes, call `folio_add_golden_order` **in that same turn** (do not wait for handover).
   - Include a crisp `title`, verbatim `quote`, verifiable `source` (never fabricate IDs), and aligned `points`.
   - Use `supersedes: [old_ids]` when the human reverses or refines a prior decision; clarify ambiguous conflicts before acting.
   - Never disguise agent inferences, open questions, or one-off operational directives as human Golden Orders.

2. **Final-State Docs vs. Process Ledger (`history.md`, append-only)**
   - Keep topic free docs (`design.md`, `findings.md`, etc.) in their **latest final state** (prefer `folio_edit_doc` for targeted updates). Never stack "Previously X / Now Y" logs inside free docs.
   - Sink milestones, verified evidence, and superseded approaches into `history.md` via `folio_append_history`.
   - Only call `folio_delete_doc` within authorized scope and record the removal in `history.md` first.

3. **One-Page Cover (`index.md`, ≤ 8 KiB)**
   - Execute handover updates in order: flush `golden-order.md` → append `history.md` → sync final-state free docs → refresh `index.md`.
   - Refresh `index.md` on every milestone/handover with: **Goal**, **Current Status**, **Key Constraints / Decision Pointers** (cite `golden-order.md #n`), **Open Questions & Agent Inferences** (clearly separated from human decisions), **Next Steps**, and **File Directory** (matching `folio_list(case_id)`). See [references/index-example.md](references/index-example.md).

## Operating Rules
- **Reuse first & read selectively**: check `folio_list` / `folio_search` before `folio_create_case`; read `index.md`, `golden-order.md`, and targeted ranges rather than dumping whole Cases.
- **Concurrency & edit safety**: reuse each write's returned `revision` on chained edits; expand context lines on `EDIT_AMBIGUOUS`; on `REVISION_CONFLICT`, re-read the latest server content and merge concurrent changes without silently dropping others' edits.
- **No scratchpads**: never store raw transcripts, intermediate drafts, `.jsonl`/`.log` dumps, or binaries in a Case—reference external L0 session IDs (`cocomem`), repo paths, or PR URLs instead.
- **No empty checkpoints**: skip writes on pure read-only inspection; paginate full files before any full-file replacement; verify actual deliverables against `golden-order.md` before declaring completion.
- **Closing / Archiving**: update final-state `index.md`, append closing summary to `history.md`, and archive explicitly via `folio_update_case(case_id, expected_revision, archived: true)` using the Case metadata `revision` from `folio_list` (not `index.md`'s file revision). Writing to an archived Case does not unarchive it.
- **Post-write receipt**: briefly report `case_id`, modified files with new `revision`s, any appended `#n` ledger numbers, and archive status if changed.

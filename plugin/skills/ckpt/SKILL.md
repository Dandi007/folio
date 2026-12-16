---
name: "ckpt"
description: "Folio write-side skill: open/checkpoint/handover/close Cases (c-*), capture human Golden Orders, update Memory Cards (m-*), and curate bloated or duplicate Cases."
---

# Folio `ckpt` (Write: Checkpoint / Handover / Remember / Curate)

Use `ckpt` for all Folio writes:
- **Memory Cards (`kind="memory"`, `m-*`)**: for verifiable recurring facts, read [references/remember.md](references/remember.md).
- **Case Curation / Hygiene**: for slimming oversized `index.md`, merging duplicates, or auditing stale Cases, read [references/curate.md](references/curate.md).
- **Work Cases (`kind="case"`, `c-*`)**: externalize active context so any human or agent can resume immediately without reading raw chat history.

## Core Invariants (Non-Negotiable)

1. **Human Intent Isolation (`golden-order.md`, append-only)**
   - Capture aligned human goals, constraints, trade-offs, vetoes, and scope changes via `folio_add_golden_order` before acting on a direction change or at checkpoint.
   - Include a crisp `title`, verbatim `quote`, verifiable `source` (never fabricate IDs), and aligned `points`.
   - Use `supersedes: [old_ids]` when the human reverses or refines a prior decision; clarify ambiguous conflicts before acting.
   - Never disguise agent inferences, open questions, or one-off operational directives as human Golden Orders.

2. **Final-State Docs vs. Process Ledger (`history.md`, append-only)**
   - Keep topic free docs (`design.md`, `findings.md`, etc.) in their **latest final state** (prefer `folio_edit_doc` for targeted updates). Never stack "Previously X / Now Y" correction logs inside free docs.
   - Sink milestones, verified evidence, and superseded approaches into `history.md` via `folio_append_history`.

3. **One-Page Cover (`index.md`, ≤ 8 KiB)**
   - Refresh `index.md` on every milestone/handover so a newcomer can orient in seconds: **Goal**, **Current Status**, **Key Constraints / Decision Pointers** (cite `golden-order.md #n` rather than duplicating verbatim), **Open Questions & Agent Inferences** (clearly separated from human decisions), **Next Steps**, and **File Directory** (matching `folio_list(case_id)`). See [references/index-example.md](references/index-example.md).

## Operating Rules
- **Reuse first**: check `folio_list` / `folio_search` before `folio_create_case`; read selectively (`index.md` + `golden-order.md` + targeted ranges) rather than dumping whole Cases.
- **No scratchpads**: never store raw transcripts, intermediate drafts, `.jsonl`/`.log` dumps, or binaries in a Case—reference external L0 session IDs (`cocomem`), repo paths, or PR URLs instead.
- **No empty checkpoints**: skip writes on pure read-only inspection; paginate full files before any full-file replacement; verify actual deliverables against `golden-order.md` before declaring completion.
- **Closing / Archiving**: update final-state `index.md`, append closing summary to `history.md`, and archive explicitly via `folio_update_case(case_id, expected_revision, archived: true)`.
- **Post-write receipt**: briefly report `case_id`, modified files with new `revision`s, any appended `#n` ledger numbers, and archive status if changed.

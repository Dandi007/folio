---
name: "curate"
description: "Folio Case Curation and Hygiene skill. Use when slimming bloated Cases or oversized index.md (over 8 KiB), merging fragmented or duplicate Cases, auditing stale active Cases for archiving, or pruning redundant draft and machine-noise free docs."
---

# Folio `curate` (Slim / Merge / Archive Hygiene)

Use `curate` to fight long-term entropy across single or multiple Folio **Cases**—keeping `index.md` concise and final-state, consolidating fragmented Cases, archiving stale work, and pruning noise without losing human intent or verifiable evidence.

## 1. Scope & Authorization Gate

- Confirm the target scope before mutating: a single bloated Case, a set of related Cases, or a broader active-list hygiene pass.
- If the user asks for an audit, review, or proposal only, stay read-only and return the diagnosis plus proposed actions (`keep_active` / `slim` / `merge` / `archive` / `prune`). Execute mutations only within explicit authorization.

## 2. Non-Negotiable Red Lines

1. **Never mutate or delete existing ledger entries**: `golden-order.md` and `history.md` are append-only historical ground truth. Read them to align facts; only append new entries when needed.
2. **Zero fabrication**: Never invent PR numbers, file paths, Case/doc IDs, URLs, metrics, or conclusions absent from the source material. Preserve every still-valid external pointer, ID, PR link, and verified conclusion.
3. **Prefer archiving over deleting**: If there is any doubt whether a Case or free doc still carries useful context, decisions, or evidence, archive or retain it rather than deleting.

## 3. Workflow A — Slimming a Bloated Case (`INDEX_TOO_LARGE` / Final-State Rewrite)

1. Call `folio_list(case_id)` to inspect Case metadata (`revision`, `archived`, `tags`) and all file sizes, then read the full `index.md` (paginating if `has_more: true`), `golden-order.md`, and recent `history.md` context as needed.
2. Identify detailed tables, inventories, or specifications bloated inside `index.md` that belong in topic free docs; create or update those free docs first if they do not already hold that detail.
3. Rewrite `index.md` into a crisp, final-state one-page cover safely under **8 KiB** (target ~4–7 KiB; follow `ckpt`'s `references/index-example.md`):
   - Remove "Previously X / Updated Y / ~~deprecated~~" correction narratives and duplicated status blocks.
   - Replace verbatim decision dumps with concise `golden-order.md #n` pointers.
   - Ensure the File Directory accurately reflects all retained free docs.
4. Append a concise `folio_append_history` chunk summarizing what superseded process details were moved out of `index.md` and which redundant free docs (if any) were removed.
5. Refresh `title` / `tags` via `folio_update_case` if the current title is noisy or tags are missing.

## 4. Workflow B — Merging Fragmented or Duplicate Cases

1. **Verify true overlap**: Similar titles are only a clue—read each candidate's `index.md`, `golden-order.md`, and file list via `folio_list(case_id)` to confirm they cover the same effort. Do not force-merge distinct projects or independent major phases.
2. **Select one surviving target Case**: Choose the richer, canonical, or more active Case as the target (avoid chained merges A → B → C).
3. **Migrate content into the target Case first**:
   - Copy unique authoritative free docs from source to target via `folio_write_doc` (rename cleanly if a filename collides; never clobber unique target content).
   - Preserve active human constraints from source `golden-order.md`: either link `<source_case_id>/golden-order.md` in target `index.md` or append distilled aligned entries into target `golden-order.md` with explicit provenance referencing `<source_case_id>` and original entry numbers.
   - Refresh target `index.md` to integrate the merged scope and files, and append a `history.md` chunk recording the merge from `<source_case_id>`.
4. **Close and redirect the source Case**:
   - Append a `history.md` entry in source stating it was merged into `<target_case_id>` and summarizing migrated assets.
   - Replace source `index.md` with a short redirect banner pointing readers to `<target_case_id>` (plus a note that `golden-order.md` and `history.md` remain archived here for provenance).
   - Archive source explicitly via `folio_update_case(source_id, expected_revision, archived: true)`.
5. **Update discoverable backlinks**: Run `folio_search(source_id)` across active Cases and update stale references within authorized scope. Never claim all external backlinks outside Folio were exhaustively updated.

## 5. Workflow C — Active-List Hygiene & Conservative Free-Doc Pruning

- **Audit zombie active Cases**: Use `folio_list()` (sorted by `updated_at` descending) to spot completed, cancelled, or long-dormant Cases still marked `archived: false`. Read `index.md` to confirm closure before calling `folio_update_case(case_id, expected_revision, archived: true)`.
- **Prune free docs conservatively**:
  - Never delete `index.md`, `golden-order.md`, or `history.md`.
  - Delete via `folio_delete_doc` **only** obvious machine noise (`.log`, `.jsonl`, `prompt.md`, intermediate `draft-*`, lock/trace artifacts), exact duplicate copies, or clearly superseded scratch files within authorized scope.
  - Retain all core specs, designs, SOPs, ledgers, acceptance reports, and handoff cards; when in doubt, keep.
  - Record every deleted filename and reason in `history.md` and remove deleted entries from `index.md`'s File Directory (deleted files remain recoverable via `at_revision`).

## 6. Report Curation Results

After execution (or in a dry-run proposal), summarize concisely:
- Each touched `case_id` and action taken (`slimmed`, `merged -> <target>`, `archived`, `pruned`, or `kept untouched`).
- Before/after byte size for rewritten `index.md` files (confirming ≤ 8 KiB).
- Any deleted free docs (with reasons) and any ambiguous items deliberately preserved for human decision.

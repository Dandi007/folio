[简体中文](./skill.md) | **English**

# Folio Plugin (Skill) Contract (v1)

> This specification defines the scope, three orthogonal core Skills (**`ckpt` / `report` / `curate`**), and best-practice habits of the lightweight client-side Folio Plugin.
> Structural integrity is enforced by the [MCP server write gate](./mcp.en.md); semantic quality and full-lifecycle collaboration taste are guided by this Skill layer (see [ADR-0003](../adr/0003-runtime-agnostic-thin-skill-plugin.en.md), [ADR-0005](../adr/0005-history-ledger-ckpt-and-drop-status-enum.en.md), and [ADR-0006](../adr/0006-simplify-v1-contract.en.md)).

---

For an unfamiliar Case, call `folio_list(case_id)` first. Read existing files by name. An empty file list is valid. Apply the Work workflow below only to Work Cases with protected cover and append-only ledgers. Never create a missing cover or ledger implicitly.

Inspect `fixed_files` and each file’s `rule` via `folio_list(case_id)` before adding or deleting files. Template names indicate origin only.

## 1. Scope & Boundary

- **Skill-only distribution**: Decoupled from any specific agent runtime; the plugin ships on-demand Skills (methodology and operating guidance) without client lifecycle hooks, session binding, or execution loop control.
- **Independently evolvable**: Any MCP-capable agent stays structurally safe via server write gates even without the plugin; installing the plugin provides consistent, high-taste habits across writing/handover, read-only reporting/resume, and curation/hygiene.

---

## 2. Three Orthogonal Core Skills

To prevent routing mismatches and context bloat, the plugin converges on **3 orthogonal, minimal Skills**:

### 2.1 `ckpt` (Write Side: Open, Mid-Session Capture, Handover & Close)

The core write-discipline Skill for creating Cases, capturing human decisions mid-session, advancing milestones/handoffs, and archiving completed work:

1. **Mid-session `Golden Order` capture**: Whenever goals, trade-offs, vetoes, corrections, quality bars, or scope changes are aligned, append via `folio_add_golden_order` **in the same turn** (do not wait for handover; use `supersedes` when reversing prior decisions; preserve verbatim quotes and verifiable provenance without fabrication or over-generalization).
2. **Four-step handover flow**: At milestones or handoffs, execute in order: (1) flush remaining aligned intent to `golden-order.md` → (2) append milestone progress, verified evidence, and superseded approaches via `folio_append_history` → (3) update authoritative free docs to final state (preferring `folio_edit_doc`; logging any authorized `folio_delete_doc` in `history.md`) → (4) refresh the one-page `index.md` (Goal, Current Status, `golden-order.md #n` pointers, Open Questions & Agent Inferences, Next Steps, and exact flat File Directory matching `folio_list(case_id)`; split detail into free docs on `INDEX_TOO_LARGE`).
3. **Pre-delivery verification & explicit closing**: Check real outputs against `golden-order.md` constraints before claiming completion; when an effort finishes or pauses indefinitely, read Case metadata `revision` via `folio_list(case_id)` and explicitly archive via `folio_update_case(..., archived: true)`.

### 2.2 `report` (Read Side: Resume, Status Brief & Discussion Synthesis)

The strictly read-only Skill for resuming work, briefing status/blockers, or synthesizing multi-round discussions for human review:

1. **Progressive read-only disclosure**: Start with `folio_read(case_id)` for `index.md`, inspect metadata/files via `folio_list(case_id)` as needed, read `golden-order.md`, and selectively fetch line ranges via `folio_search` + `folio_read`. **Never write back just for reading** (writes pollute `updated_at` ordering).
2. **Clues vs. live reality**: Treat Case records as high-signal clues rather than guaranteed live state. Verify load-bearing live claims ("running", "merged", "deployed", "blocked") when accessible; otherwise cite the timestamp and mark as **unverified**, explicitly flagging any discrepancy with reality.
3. **Structured synthesis & handoff**: Clearly separate confirmed human decisions, verified observations, and agent recommendations/open questions. Hand off to `ckpt` whenever saving or new human constraints arise.

### 2.3 `curate` (Hygiene Side: Slim, Merge & Archive Maintenance)

The anti-entropy maintenance Skill for compressing oversized `index.md` (`> 8 KiB`), merging fragmented/duplicate Cases, auditing zombie active Cases, and conservatively pruning draft/machine noise:

1. **Immutable ledgers, zero fabrication, archive over delete**: Never mutate or delete existing `golden-order.md` / `history.md` entries; never invent paths, PRs, IDs, or metrics during rewrites; retain or archive whenever value is uncertain.
2. **Three standard workflows**: (1) **Single-Case slimming** (move details to free docs, sink superseded history into `history.md`, compress `index.md` safely below 8 KiB); (2) **Safe Case merge** (migrate unique free docs and decision pointers to target first, log merge in both `history.md` files, turn source `index.md` into a redirect and set `archived: true`, update discoverable active backlinks); (3) **Active-list hygiene & conservative pruning** (archive closed/dormant Cases; delete only clear machine noise, duplicates, or obsolete scratch drafts within authorized scope and log removals in `history.md`).

---

## 3. Five Daily Habits the Plugin Must Convey

1. **One Case per effort—never a scratchpad or automation dump**
   - Check `folio_list` / `folio_search` before creating a Case; reuse existing Cases to avoid fragmentation.
   - Never dump unbounded team streams, entire codebases, large binaries, or automated scratch artifacts (`prompt`, `draft-*`, `.jsonl`/`.log`, traces, one-off smoke tests) into Cases.
   - Respect boundaries: a Case is the shared working archive for one effort; durable cross-project knowledge belongs in a Wiki/docs repo, and private cross-task preferences belong in Memory.

2. **Capture `Golden Order` immediately and with high signal**
   - `golden-order.md` is neither a raw chat dump nor a log of one-off commands, yet aligned constraints and corrections should be recorded in the turn they emerge.
   - Keep agent inferences and open questions in `index.md` or free docs—never disguise speculation as human decisions; verify real outputs against `golden-order.md` before delivery.

3. **Keep docs final-state, sink history to `history.md`, archive explicitly**
   - Neither `index.md` nor free docs should accumulate "was X / now Y" narratives; sink superseded context into `history.md`.
   - Explicitly call `folio_update_case(..., archived: true)` when closing work; avoid no-op writes when nothing changed so `updated_at` stays high-signal.

4. **Progressive disclosure, truncation safety & no-reread editing**
   - Start with `folio_read(case_id)` for `index.md` and read selectively; when `has_more: true` (default cap 400 lines / 32 KiB), paginate before any full-file `folio_write_doc`—never overwrite from a truncated slice.
   - Prefer `folio_edit_doc` for existing files; reuse returned `revision` for chained edits; merge on `REVISION_CONFLICT` and use returned line numbers on `EDIT_AMBIGUOUS`.

5. **Verify reality when reporting; never mutate on pure reads**
   - Cross-check load-bearing live status claims against reality or mark them timestamped/unverified; pure read-only briefings never mutate Case state.

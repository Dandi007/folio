[简体中文](./skill.md) | **English**

# Folio Plugin (Skill) Contract (v1)

> This specification defines the boundaries, core **`ckpt`** Skill, and best-practice habits of the lightweight client-side Folio Plugin.
> Structural integrity is enforced by the [MCP server write gate](./mcp.en.md); semantic quality and good collaboration taste are guided by this Skill layer (see [ADR-0003](../adr/0003-runtime-agnostic-thin-skill-plugin.en.md), [ADR-0005](../adr/0005-history-ledger-ckpt-and-drop-status-enum.en.md), and [ADR-0006](../adr/0006-simplify-v1-contract.en.md)).

---

## 1. Scope & Boundary

- **Skill-only distribution**: Decoupled from any specific agent runtime; the plugin ships on-demand Skills (methodology and usage guidance) without hooking into client execution loops.
- **Independently evolvable**: Any MCP-capable agent stays structurally safe via server write gates even without the plugin; installing the Skill provides consistent, high-taste collaboration habits.

---

## 2. Core Skill: `ckpt` (Checkpoint / Handover)

The plugin must provide a core Skill named **`ckpt`**—conceptually equivalent to **Handover**. Invoked at milestones, before switching sessions, or when handing off to another collaborator, it guides the agent to externalize everything worth keeping into the Case in four steps:

1. **Capture human intent (`golden-order.md`)**: Distill newly aligned human constraints, goals, and trade-offs (excluding one-off operational directives) and append via `folio_add_golden_order` (using `supersedes` when reversing prior decisions).
2. **Log the process ledger (`history.md`)**: Append a numbered chunk via `folio_append_history` recording milestone progress, verified evidence, and superseded approaches so history remains searchable.
3. **Update authoritative free docs**: Refresh relevant free docs with `folio_write_doc` / `folio_edit_doc` so **every free doc holds the latest, most accurate final state** for its topic.
4. **Refresh the one-page cover (`index.md`)**: Rewrite `index.md` (goal, current status, next steps, open questions, and material index) in final state via `folio_write_doc` / `folio_edit_doc`, keeping it concise (split details into free docs if `INDEX_TOO_LARGE` is returned).

---

## 3. Four Daily Habits the Skill Must Convey

1. **One Case per effort—neither a chat scratchpad nor a catch-all ledger**
   - Check `folio_list` / `folio_search` before creating a Case; reuse existing Cases to avoid fragmentation.
   - Never dump an entire department's unbounded stream, raw logs, or unrelated topics into one Case.

2. **Keep `Golden Order` high-signal—never a mechanical transcript**
   - `golden-order.md` is neither a raw chat dump nor a log of one-off instructions.
   - Record only distilled, aligned constraints, red lines, and rationale (with key quotes and provenance). Keep agent inferences and open questions in `index.md` or free docs—never disguise speculation as human decisions.

3. **Keep docs final-state; sink history into `history.md`**
   - Neither `index.md` nor free docs should accumulate "was X / now Y" correction narratives; sink superseded context worth keeping into `history.md` chunks.

4. **Progressive disclosure & no-reread editing**
   - On handoff, read the one-page `index.md` first via `folio_read(case_id)` (and relevant `golden-order.md` entries as needed), then combine line-numbered `folio_search` hits with targeted `folio_read(start_line, end_line)` calls; search `history.md` only when tracing provenance.
   - Reuse the `revision` returned in write/edit receipts for chained edits instead of routinely re-reading whole files.

[简体中文](./skill.md) | **English**

# Folio Plugin (Skill) Contract (v1)

> This document specifies the boundaries, core **`ckpt`** Skill, and best-practice habits of Folio's lightweight client-side Plugin.
> Structural integrity is enforced by the [MCP write gate](./mcp.en.md); semantic quality and collaborative good taste are guided by this Skill layer (see [ADR-0003](../adr/0003-runtime-agnostic-thin-skill-plugin.en.md), [ADR-0005](../adr/0005-history-ledger-ckpt-and-drop-status-enum.en.md)).

---

## 1. Scope & Boundary

- **Skill-only distribution**: The Plugin is runtime-agnostic and delivers on-demand Skills (methodology and operating guidance) to external agents without intervening in client execution loops.
- **Graceful degradation**: Any MCP-capable agent can safely use Folio without the Plugin because the server write gate protects structure; installing the Skill adds consistent, high-quality collaborative habits.

---

## 2. Core Skill: `ckpt` (Checkpoint / Handover)

The Plugin must ship a core Skill named **`ckpt`**—conceptually equivalent to **Handover**—used whenever a phase advances, a session ends, or work changes hands. It guides the agent to cleanly dump everything from active cognition that belongs in the Case:

1. **Capture human intent (`Golden Order`)**: distill newly aligned human constraints, goals, and trade-offs (excluding one-off operational commands) and append via `folio_add_golden_order` (using `supersedes` when direction changes).
2. **Record the process ledger (`History`)**: append milestones, verified findings, and superseded context as a chunk via `folio_append_history` so the causal trail stays searchable.
3. **Update authoritative facts (Free Docs)**: update relevant Free Docs via `folio_write_doc` / `folio_edit_doc` so **every Free Doc reflects the latest, most accurate final state** for its topic.
4. **Refresh the one-page cover (`Index`)**: call `folio_update_index` to rewrite status, next steps, and file manifest in final state, keeping it compact (splitting details into Free Docs if `INDEX_TOO_LARGE` is returned).

---

## 3. Four Everyday Habits Encoded by Skills

1. **One Case per effort—never for one-off chat or endless department-wide dumps**
   - Check `folio_list` / `folio_search` before creating a new Case; reuse existing Cases to avoid fragmentation.
   - Never cram an entire team's indefinite logs, raw test dumps, or unrelated workstreams into one Case.

2. **Keep `Golden Order` high-density—never a mechanical chat log**
   - `Golden Order` is neither a raw transcript dump nor a log of one-off commands.
   - Record only distilled, understood, aligned constraints, guardrails, and rationale (with key quotes and provenance); keep agent hypotheses and open questions in `Index` or Free Docs.

3. **Keep documents in final state; sink history into `History`**
   - Neither `Index` nor Free Docs should stack "Previously X / Latest Y" narratives; move superseded context into `History` chunks.

4. **Progressive disclosure & no redundant re-reads**
   - On onboarding, read the one-page `Index` (and relevant `Golden Order` entries) first, then use `folio_search` line numbers and `folio_read(start_line, end_line)` to load only needed slices of Free Docs; search `History` only when tracing provenance.
   - Reuse the fresh `revision` returned by every write/edit receipt for consecutive edits instead of routinely re-reading the full file.

[简体中文](./skill.md) | **English**

# Folio Plugin (Skill) Contract (v1)

> This document specifies the boundaries and core best practices of Folio's lightweight client-side Plugin (Skills).
> Structural integrity is enforced by the [MCP write gate](./mcp.en.md); semantic quality and collaborative good taste are guided by this Skill layer (see [ADR-0003](../adr/0003-runtime-agnostic-thin-skill-plugin.en.md)).

---

## 1. Scope & Boundary

- **Skill-only distribution**: The Plugin is runtime-agnostic and delivers on-demand Skills (methodology and operating guidance) to external agents without intervening in client execution loops.
- **Graceful degradation**: Any MCP-capable agent can safely use Folio without the Plugin because the server write gate protects structure; installing the Skill adds consistent, high-quality collaborative habits.

---

## 2. Four Core Practices Encoded by Skills

1. **One Case per effort—never for one-off chat**
   - Check `folio_list` / `folio_search` before creating a new Case; reuse existing Cases to avoid fragmentation.
   - Create a Case only when work spans sessions, involves multiple collaborators, or produces durable outputs.

2. **Distill, understand, and align human constraints and intent before writing to `Golden Order`**
   - `Golden Order` is neither a raw chat dump nor a mechanical transcript of every remark.
   - Agents synthesize the human's real intent, constraints, trade-offs, and rationale, align on them, and then call `folio_add_golden_order` (with key quotes and verifiable provenance).
   - Agent hypotheses, inferences, and open questions belong in `Index` or Free Docs—never disguised as human decisions.
   - When the human changes direction, append a new entry with `supersedes` referencing the superseded entry number(s).

3. **Refresh `Index` in final state on milestones and handoffs**
   - Whenever a phase advances or work changes hands, call `folio_update_index` to rewrite current status and next steps in final state.
   - Never stack "Previously X / Latest Y" narratives on `Index`; move superseded process context into a Free Doc if worth keeping.

4. **Progressive disclosure & no redundant re-reads**
   - On onboarding, call `folio_read` on `Index` (and relevant `Golden Order` entries) first, then use `folio_search` line numbers and `folio_read(start_line, end_line)` to load only needed slices of Free Docs.
   - Reuse the fresh `revision` returned by every write/edit receipt for consecutive edits instead of routinely re-reading the full file.

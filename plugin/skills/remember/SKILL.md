---
name: remember
description: Create or update verifiable cross-session Memory Cards (kind="memory", m-*) in Folio, or route task progress to folio:ckpt. Use when asked to "remember this", "update memory", or proactively record verified recurring facts (addresses, paths, conventions, user preferences, incident root causes). Does not write to Wiki or fabricate session history.
---

# Folio Remember — Verifiable Fact Cards (`kind="memory"`)

Memory Cards in Folio are single-file final-state Cases (`kind="memory"`, ID prefix `m-*`) storing only `index.md`. Revision history is preserved automatically in Folio snapshots (`folio_read(..., at_revision=N)`).

## Choose the Right Destination

| Content | Destination | Tool / Skill |
|---|---|---|
| Stable verifiable facts, env topology, paths, ports, user preferences, recurring feedback, incident root causes | **Folio Memory Card** (`kind="memory"`, `m-*`) | This skill (`folio_create_case(kind="memory")` / `folio_edit_doc` / `folio_write_doc`) |
| Active task goals, progress, human Golden Orders, milestones, handoffs | **Folio Work Case** (`kind="case"`, `c-*`) | `folio:ckpt` |
| Long-form knowledge synthesis, papers, conceptual essays | **Wiki** | Only when explicitly delegated to Wiki; never auto-write Wiki here |

One fact belongs to one primary home. Cross-reference by ID (`m-*` / `c-*`) instead of duplicating full text.

## Search Before Writing (No Duplicate Cards)

1. Search existing Memory Cards first: `folio_search(q="<keywords>", kind="memory")` and/or `folio_list(kind="memory", tag="<tag>")`.
2. **Existing card found**: read it with `folio_read(case_id="m-...")` and `folio_list(case_id="m-...")` to get current `revision`, then **update** it in place.
3. **No matching card**: create a new Memory Card.
4. **Conflicting fact on an existing topic**: update the existing card (preserving valid facts) rather than creating a second contradictory card.

## Create a New Memory Card

Call `folio_create_case` with:
- `kind`: `"memory"`
- `title`: concise lowercase kebab-case slug (e.g., `api-gateway-endpoints`, `folio-service-topology`)
- `description`: crisp one-line summary (shown in `SessionStart` `<memory-index>` when pinned and in `folio_list`)
- `pinned`: `true` **only** for the rare ~10 facts every session must know; default `false`
- `tags`: include one type tag (`type:user`, `type:feedback`, `type:project`, `type:reference`, or `type:incident`) plus 1–4 domain tags
- `index_body`:

```markdown
# <Title>
Last verified: YYYY-MM-DD

## Fact
- Concrete verifiable facts with dates, addresses, paths, or commands.
- Separate verified conclusions from references.

## How to Verify
```bash
# Command or check that confirms the facts above still hold
```

## References
- Related Folio Cases (`c-*`), Memory Cards (`m-*`), repos, or docs.
```

## Update or Deprecate an Existing Card

1. **Edit body**: prefer `folio_edit_doc(case_id="m-...", filename="index.md", expected_revision=<file_rev>, edits=[...])` for targeted changes, or `folio_write_doc` when rewriting to clean final state. Refresh `Last verified: YYYY-MM-DD` only for facts actually verified today.
2. **Update metadata**: use `folio_update_case(case_id="m-...", expected_revision=<case_rev>, ...)` to update `title`, `description`, `pinned`, `tags`, or `archived`.
3. **Obsolete facts**: do not silently discard provenance — note the replacement card ID (`m-*`) in `index.md`, add tag `deprecated` (or `stale` if unverified), and set `archived: true`, `pinned: false`.
4. **Conflict handling**: on `REVISION_CONFLICT`, re-read via `folio_read` / `folio_list(case_id=...)` and re-apply without overwriting concurrent changes.

## Hard Guardrails

- Memory Cards only have `index.md` — never attempt `folio_add_golden_order`, `folio_append_history`, or extra free docs on `m-*`.
- Never write unverified guesses, ephemeral task checklists, or raw secrets/tokens into Memory Cards.
- Report the saved card ID (`m-*`), revision, and concise summary of what changed.

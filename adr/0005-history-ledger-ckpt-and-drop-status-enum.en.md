[简体中文](./0005-history-ledger-ckpt-and-drop-status-enum.md) | **English**

# ADR-0005: Add `History` Ledger, Define Core `ckpt` Skill, and Drop `status` Enum

- **Status**: Accepted (supersedes the "only two first-class citizens" bound in [ADR-0001](./0001-two-first-class-citizens.en.md))
- **Date**: 2026-12-10

## Context

An empirical audit of 1,486 real production workspaces surfaced three clear findings:

1. **Manual 4-state `status` enums fail in practice**: over 76% of `active` items had gone untouched for >30 days; humans and agents rarely remember to flip `active / paused / completed / archived`, flooding active listings with zombie noise.
2. **Final-state documents need an append-only pressure valve**: both `Index` and every Free Doc must stay at the latest, most accurate final state. Without an append-only process ledger to absorb milestones and superseded conclusions, writers either hoard stale paragraphs or lose audit provenance.
3. **Unbounded `Index` growth & missing handover ritual**: extreme cases grew `Index` to 112 KB, defeating one-page onboarding; handoffs needed a crisp standard Skill for dumping active cognition into the Case.

## Decision

1. **Three First-Class Citizens**: every Case has `Index` (one-page final-state cover with an `8 KiB` `INDEX_TOO_LARGE` soft warning), `Golden Order` (append-only human-intent ledger), and `History` (append-only chunk process ledger), backed by dedicated `folio_add_golden_order` and `folio_append_history` MCP tools.
2. **Final-state Free Docs**: every Free Doc maintains authoritative final-state facts for its topic, while historical evolution sinks into `History` chunks (retrieved via `folio_search` when needed).
3. **Drop the 4-state `status` enum**: rely on objective `updated_at` (`updated_at DESC` default + `updated_since` filter) plus a minimal `archived: boolean` (default `false`); normalize `tags` to lowercase deduplicated server-side.
4. **Core `ckpt` Skill**: define **`ckpt`** (Checkpoint / Handover) as the core Plugin Skill standardizing the 4-step cognitive dump (`Golden Order` → `History` chunk → authoritative Free Docs → one-page `Index`).

## Consequences

- **Positive**: `Index` and Free Docs stay clean and authoritative over long horizons while preserving an intact searchable audit trail; zombie `active` noise disappears; handoffs become crisp and repeatable via `ckpt`.
- **Trade-off**: MCP surface grows from 9 to 10 tools (`folio_append_history`), with completely orthogonal semantics across both ledgers.

[简体中文](./0001-two-first-class-citizens.md) | **English**

# ADR-0001: Only Two First-Class Citizens per Case: `Index` and `Golden Order`

- **Status**: Accepted
- **Date**: 2026-12-10

## Context

Externalizing context around an effort faces two opposing failure modes:
- **Too loose** (unconstrained Markdown folders): multi-agent writes rapidly degrade—covers turn into append-only logs mixing stale and current state, and explicit human constraints get paraphrased out of shape.
- **Too rigid** (hard-coding mandatory server schemas for `history.md`, `context.md`, `progress.md`, `design.md`, etc.): creates writing friction and forces diverse workflows (research, debugging, engineering, writing) into a one-size-fits-all template.

## Decision

Each Case has **two and only two First-Class Citizens** protected by hard server-side write gates:
1. **`Index` (the cover)**: updated incrementally by section, with configurable required sections pinned at the top, always maintained in final state.
2. **`Golden Order` (human-intent ledger)**: physically enforced as `append`-only on the server, with automatic `#n` numbering and `supersedes` validation.

All other documents (research, designs, process history, evidence, drafts) are Free Docs with unrestricted naming and formatting, governed only by path safety, plain-text size limits, and Revision CAS.

## Consequences

- **Positive**: Minimum necessary constraint protecting the two non-negotiables (uncorrupted current truth + undistorted human intent) while staying flexible across any domain.
- **Trade-off**: Structured process logs (such as `history.md`), when desired, are maintained by convention or Skills rather than enforced by the server write gate.

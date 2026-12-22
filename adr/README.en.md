[简体中文](./README.md) | **English**

# Architecture Decision Records (ADR)

This directory records key design trade-offs behind Folio and why they were made.

- **`README` / `PHILOSOPHY` / `spec/` describe only the final state**: always what Folio is today, free of historical back-and-forth.
- **`adr/` is append-only**: records *why* each trade-off was chosen (Context → Decision → Consequences). If a decision is later reversed, add a new ADR that `Supersedes` it instead of editing history.

## Index

| ID | Title | Status |
|---|---|---|
| [0001](./0001-two-first-class-citizens.en.md) | Only Two First-Class Citizens per Case: `Index` and `Golden Order` | Superseded by 0005 |
| [0002](./0002-semantic-mcp-over-engine-primitives.en.md) | Separate 5 Engine Primitives from the Semantic MCP Surface | Superseded by 0006 |
| [0003](./0003-runtime-agnostic-thin-skill-plugin.en.md) | Stay Runtime-Agnostic with a Thin Skill-Only Plugin | Accepted |
| [0004](./0004-flat-case-and-llm-ergonomic-edits.en.md) | Flat Single-Level Cases & LLM-Ergonomic File Read/Edit Interfaces | Amended by 0008 |
| [0005](./0005-history-ledger-ckpt-and-drop-status-enum.en.md) | Add `History` Ledger, Define Core `ckpt` Skill, and Drop `status` Enum | Amended by 0006 |
| [0006](./0006-simplify-v1-contract.en.md) | Simplify v1 Core Contract — Unify `index.md` File Model, Drop Redundant Constraints, and Decouple Multi-Tenant Extension | Accepted |
| [0007](./0007-docker-blackbox-e2e-and-stateful-verification.en.md) | Adopt Pure-Docker Black-Box E2E, Stateful Model-Based Testing, and Tiered Verification as the Core Acceptance Moat | Accepted |
| [0008](./0008-virtual-paths-and-s3-binary-files.en.md) | S3-Style Virtual Relative Paths and S3-Compatible Binary Files | Accepted |
| [0009](./0009-case-metadata.en.md) | Application metadata on Cases | Accepted |
| [0010](./0010-work-scaffold.en.md) | Creation-time Work scaffold | Accepted |
| [0011](./0011-metadata-patch.en.md) | Partial Metadata updates | Accepted |
| [0012](./0012-declarative-templates.en.md) | Declarative Case templates | Accepted |
| [0013](./0013-materialize-templates.en.md) | Materialize historical template snapshots | Accepted |

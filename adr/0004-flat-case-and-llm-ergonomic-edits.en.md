[简体中文](./0004-flat-case-and-llm-ergonomic-edits.md) | **English**

# ADR-0004: Flat Single-Level Cases & LLM-Ergonomic File Read/Edit Interfaces

- **Status**: Accepted
- **Date**: 2026-12-10

## Context

Two interface choices directly determine agent ergonomics and context-window efficiency:

1. **Nested subdirectories inside a Case**: allowing arbitrary trees like `a/b/c/note.md` forces agents to traverse directories and risks path mistakes, while a real Case typically holds only a handful to a dozen files where hierarchy adds noise rather than clarity.
2. **Redundant full-file re-reads before edits**: modern LLMs are heavily trained on `Read (line ranges) / Write / Edit (targeted replacement) / Search (line-numbered hits)`. If an external store only offers character-offset pagination, omits fresh revisions from write receipts, or overloads full-write and partial-edit into one tool, agents are repeatedly pushed into re-reading entire files just to change a few lines.

## Decision

1. **Flat single-level Case model**: forbid `/` (as well as `\`, `.`, `..`) in filenames; `case_id + filename` is the unique coordinate so a single `folio_list(case_id)` shows every file in the Case.
2. **Align read/write/edit interfaces with native LLM file habits**:
   - **Line-first reads & search**: `folio_read` uses 1-based inclusive line ranges (`start_line / end_line`) and returns line-numbered text instead of character offsets; `folio_search` returns matching `line` numbers and snippets.
   - **Separate `folio_write_doc` and `folio_edit_doc`** (extending [ADR-0002](./0002-semantic-mcp-over-engine-primitives.en.md)): create/overwrite vs. surgical partial edit are distinct tools matching native `Write / Edit` habits.
   - **No re-read after write**: every write/edit receipt returns the fresh `revision / lines / bytes` for consecutive edits without re-reading; `EDIT_AMBIGUOUS` returns matching line numbers for immediate self-correction.

## Consequences

- **Positive**: Zero path ambiguity, single-shot Case listing, and minimal redundant reads during multi-step edits—saving context tokens and reducing tool errors.
- **Trade-off**: Large Cases cannot group files into subdirectories and rely on descriptive filename prefixes (e.g. `research-a.md`, `design-b.md`) plus the `Index` directory instead.

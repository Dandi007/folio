[简体中文](./0003-runtime-agnostic-thin-skill-plugin.md) | **English**

# ADR-0003: Stay Runtime-Agnostic with a Thin Skill-Only Plugin

- **Status**: Accepted
- **Date**: 2026-12-10

## Context

It is tempting to build heavy client-side lifecycle hooks around specific agent runtimes (e.g. Claude Code, Codex, OpenCode)—auto-binding sessions, intercepting pre-compaction events, nudging checkpoints by token usage, or taking over stop loops.

In practice, heavy client-side hooks suffer from three structural flaws:
1. **Tight runtime lock-in**: switching CLIs, IDEs, or custom agents breaks everything, and maintaining per-runtime adapters quickly dwarfs the core server itself.
2. **Fighting model progress**: as models improve at tool use and context management, rigid client-side gates and nudges increasingly create friction rather than value.
3. **Misplaced responsibility**: structural safety belongs in the server write gate; semantic good taste belongs in Skills—not in client policing.

## Decision

Folio ships **no runtime lifecycle hooks, session bindings, or loop controllers** on the client side. Client-side delivery is strictly a thin **Skill-only Plugin** that teaches external agents Folio best practices (distilling and aligning human intent before writing `Golden Order`, refreshing final-state `Index` on handoff, and reading progressively).

## Consequences

- **Positive**: Zero runtime coupling—any MCP-capable client works out of the box with near-zero client maintenance overhead.
- **Trade-off**: Timeliness of `Index` refreshes and `Golden Order` entries relies on agent Skill adherence and human collaboration rather than forced client-side interception.

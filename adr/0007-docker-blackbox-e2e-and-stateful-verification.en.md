[简体中文](./0007-docker-blackbox-e2e-and-stateful-verification.md) | **English**

# ADR-0007: Adopt Pure-Docker Black-Box E2E, Stateful Model-Based Testing, and Tiered Verification as the Core Acceptance Moat

- **Status**: Accepted
- **Date**: 2026-12-11

## Context

Folio is designed to be "philosophy and contract first, with implementations generated and continuously iterated by AI agents." In AI-assisted development, traditional white-box unit tests and line-coverage metrics suffer from three structural failures:

1. **Principal-Agent Conflict (Reward Hacking)**: When a coding agent writes both the implementation and white-box unit tests, both often share the same blind spots, or the agent weakens assertions to make the build green.
2. **State-Space Blind Spots in Fixed Examples**: A stateful document archive combines revision CAS, snapshots, deletion/recreation, explicit archiving, append-only ledgers, search index synchronization, and multi-tenant isolation; fixed examples easily miss subtle interleaved state bugs.
3. **Environment Drift & Deployment Blindness**: Host-side mocked tests fail to catch container packaging bugs, SQLite WAL multi-process concurrency, real container restart persistence and ledger continuation, or messy production `docstore` migrations.

## Decision

Establish the four-pillar verification model codified in [spec/testing.en.md](../spec/testing.en.md):

1. **Pure-Docker, Physically Black-Box E2E**: Maintain E2E as a standalone package with zero imports from server source code; run each invocation in a uniquely named Compose project on an `internal: true` network with no published host ports against the real production image, covering HTTP multi-tenant and local `--stdio` parity, real container restarts, raw DB byte scans for zero plaintext tokens, and `docstore` migration.
2. **Black-Box Stateful Model-Based Testing (Stateful PBT)**: Pair a tiny in-memory Reference Oracle with `fast-check` randomized interleaved command sequences against the live Docker server, automatically shrinking any failure to a minimal reproducer.
3. **Targeted Mutation Checks**: Inject targeted faults into the 4 core write-gate invariants and multi-tenant/read-only isolation paths to verify the E2E suite actually kills regressions rather than giving a green-build illusion.
4. **Strict Three-Tier Separation**:
   - **Tier 1 (Required PR Gate)**: 100% deterministic, pure Docker, zero LLM cost;
   - **Tier 2 (On-Demand / Pre-Release)**: Real lightweight agent + `ckpt` Skill behavioral smoke in an isolated container, kept out of deterministic CI;
   - **Offline Holdout (Pre-Cutover Gate)**: Real full historical production export kept outside the repo and invisible to coding agents during implementation.

## Consequences

- **Positive**: Any future Folio implementation (in any language or storage backend) can be verified by the exact same pure-Docker black-box suite; AI agents gain a high-signal, un-gameable verification loop while humans focus on maintaining specifications.
- **Trade-off**: Full Docker E2E runs take tens of seconds and require Docker locally, mitigated via Docker layer caching, parallel-safe isolated project names, and targeted phase entrypoints (`core / restart / migrate / stdio`).

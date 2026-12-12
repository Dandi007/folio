# Reference Layout for One-Page `index.md`

Keep `index.md` under 8 KiB (comfortably ~4–7 KiB) and written strictly in **final state**. Adapt section headings to the language of the Case, but preserve the separation of facts, human decision pointers, open questions/inferences, and exact flat filenames.

```markdown
# <Clear, Self-Explanatory Case Title>

## Goal
One short paragraph stating what this effort aims to achieve, why it matters, and what "done" looks like.

## Current Status
- **Completed**: Concrete shipped deliverables with verifiable anchors (PR/MR links, commit SHAs, deployment tags, test results).
- **In Progress**: What is actively moving right now and who/what owns it.
- **Blocked / Waiting**: Explicit external dependencies or approvals pending.

## Key Constraints & Decision Pointers
Full text lives in `golden-order.md` (append-only); list pointers only:
- `#1–#2`: Core scope and non-goals (e.g., backward compatibility required; no client runtime hooks).
- `#4` (supersedes `#3`): Production cutover requires explicit per-release approval.

## Open Questions & Agent Inferences
*(Not human decisions—move to `golden-order.md` once aligned.)*
- **Open**: Should read-only tokens also expose metrics endpoint? Needs human sign-off.
- **Agent inference**: Current bottleneck appears to be cold-start FTS rebuild; pending benchmark confirmation.

## Next Steps
1. Concrete next action with owner/precondition.
2. Follow-up verification step and acceptance criteria.

## Files
- `design.md` — Final-state architecture and API contract.
- `findings.md` — Verified benchmark data and root-cause evidence.
- `rollout-plan.md` — Staging/production cutover steps and rollback commands.
- *Ledgers*: `golden-order.md` (human constraints), `history.md` (milestone & superseded audit trail).
- *External pointers*: Repo `/path/to/repo`, PR `#42`, related Case `c-1234abcd`.
```

## Checklist Before Saving `index.md`

- No "Previously X / Updated 2026-xx-xx to Y / ~~deprecated~~" narratives (sink superseded history into `history.md`).
- No verbatim dumps of `golden-order.md` entries (use `#n` pointers).
- Every filename in `Files` matches `folio_list(case_id)` exactly and carries a one-line purpose.
- Total UTF-8 size stays safely below 8 KiB (`INDEX_TOO_LARGE` threshold).

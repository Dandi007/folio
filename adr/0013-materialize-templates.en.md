# ADR-0013 · Materialize historical template snapshots

Upgrade existing Vellum stores before serving traffic. The migration includes archived entries and all tenants. Historical Cases receive Work v1 protections, Memory Cards receive a fixed protected cover, and an explicit empty rule map preserves Empty semantics. Existing complete snapshots stay intact. Ambiguous historical rules abort the transaction. Imports write snapshots directly.

Only `template`, `fixed_files` and `file_rules` are added to internal entry metadata. IDs, revisions, timestamps, application metadata, files, ledger counters and historical versions remain unchanged. Runtime policy checks require a persisted snapshot. This supersedes the fallback in ADR-0010 and ADR-0012.

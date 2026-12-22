# ADR-0012 · Declarative Case templates

Templates supply metadata defaults, initial text files and persistent rules in one creation transaction. Each instance owns its rules. Reading or writing a Case never requires the template definition. This extends ADR-0010.

Memory uses a fixed inventory with one protected cover. Keeping its namespace preserves existing IDs, authorization, search and pinned injection. A fixed inventory avoids counting files during concurrent writes. Existing entries without snapshots retain their previous guards.

Operator-provided JSON adds named templates at startup. Reserving the built-in names keeps older clients working. A new template needs no service code or database migration. Application fields have no authority over write rules.

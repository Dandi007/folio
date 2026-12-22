# ADR-0010 · Creation-time Work scaffold

A Case can start with zero files (`template: "empty"`). Omitting `template` chooses the Work scaffold. Its three initial files carry the following rules.

The server stores initial files and their rules atomically on creation. Template changes never affect existing instances. Cases predating rule snapshots retain Work v1 protections. An empty scaffold reserves no names, including `index.md`. Memory Cards always have a single protected text file.

Vellum stores the immutable path-to-rule map in private Entry metadata, separate from caller metadata. This keeps text, binary and ledger operations consistent without a schema migration. Custom rule editing remains outside this contract.

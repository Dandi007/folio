/**
 * Folio CLI entrypoint (scaffold stub for E2E harness PR).
 * Contract commands:
 *   - folio-cli token issue --db <path> --tenant <t> --actor <a> --scope <read|write> [--ttl <dur>] [--label <l>] --json
 *   - folio-cli token revoke --db <path> --id <id> --json
 *   - folio-cli token list --db <path> [--tenant <t>] --json
 *   - folio-cli migrate-docstore --db <path> --input <file> [--dry-run] [--json]
 *   - folio-cli rebuild-index --db <path> --json
 */
console.error(
  JSON.stringify({
    code: "NOT_IMPLEMENTED",
    message: "folio-cli not implemented yet (E2E red baseline)",
    argv: process.argv.slice(2),
  }),
);
process.exit(1);

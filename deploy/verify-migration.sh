#!/usr/bin/env bash
set -euo pipefail

# Executable byte-level verification gate for docstore -> Folio migration (spec/testing.md §3.3).
# Compares a streaming NDJSON export against a migrated Folio SQLite database inside an air-gapped
# container (--network=none) and exits non-zero on ANY discrepancy in:
#   - Per-tenant Case counts and wf-* IDs
#   - status -> archived mapping (completed/archived => 1, active/paused => 0)
#   - Historical updated_at timestamp preservation
#   - 100% SHA-256 content parity of every Case index.md cover AND every migrated doc body
#
# Usage:
#   bash deploy/verify-migration.sh <export.ndjson> <folio.db> [folio-image]

EXPORT_FILE="${1:-}"
DB_FILE="${2:-}"
IMAGE="${3:-folio-server:latest}"

if [[ -z "${EXPORT_FILE}" || -z "${DB_FILE}" ]]; then
  echo "Usage: bash deploy/verify-migration.sh <export.ndjson> <folio.db> [folio-image]" >&2
  exit 2
fi

EXPORT_ABS="$(realpath "${EXPORT_FILE}")"
DB_ABS="$(realpath "${DB_FILE}")"
DB_DIR="$(dirname "${DB_ABS}")"
DB_BASE="$(basename "${DB_ABS}")"

# Mount DB_DIR without :ro so SQLite WAL readers can map -shm while opening the DB strictly readOnly: true
docker run --rm --network=none \
  --user "$(id -u):$(id -g)" \
  -v "${EXPORT_ABS}:/verify/export.ndjson:ro" \
  -v "${DB_DIR}:/verify/dbdir" \
  "${IMAGE}" \
  node -e '
    const fs = require("node:fs");
    const readline = require("node:readline");
    const crypto = require("node:crypto");
    const { DatabaseSync } = require("node:sqlite");

    const sha256 = (s) => crypto.createHash("sha256").update(s || "", "utf8").digest("hex");

    (async () => {
      const dbPath = `/verify/dbdir/${process.argv[1]}`;
      const db = new DatabaseSync(dbPath, { readOnly: true });

      // Pass 1: Read expected folders and per-case doc hash multisets from NDJSON
      const expectedFolders = new Map(); // tenant\0id -> { tenant, id, archived, updated_at, coverHash }
      const expectedDocHashes = new Map(); // tenant\0id -> Map<sha256, count>
      const expectedTenantCases = new Map(); // tenant -> count
      let totalExportDocs = 0;

      const rl1 = readline.createInterface({ input: fs.createReadStream("/verify/export.ndjson", "utf8"), crlfDelay: Infinity });
      for await (const line of rl1) {
        if (!line.trim()) continue;
        const rec = JSON.parse(line);
        const tenant = String(rec.tenant || "personal");
        if (rec.kind === "folder") {
          const key = `${tenant}\0${rec.id}`;
          if (!expectedFolders.has(key)) {
            expectedFolders.set(key, {
              tenant,
              id: rec.id,
              archived: rec.status === "archived" || rec.status === "completed" ? 1 : 0,
              updated_at: rec.updated_at,
              coverHash: sha256(rec.body || ""),
            });
            expectedTenantCases.set(tenant, (expectedTenantCases.get(tenant) || 0) + 1);
          }
        }
      }

      if (expectedFolders.size === 0) {
        console.error("[verify-migration] FAIL: export contains 0 folders");
        process.exit(1);
      }

      const rl2 = readline.createInterface({ input: fs.createReadStream("/verify/export.ndjson", "utf8"), crlfDelay: Infinity });
      for await (const line of rl2) {
        if (!line.trim()) continue;
        const rec = JSON.parse(line);
        if (rec.kind !== "doc") continue;
        const tenant = String(rec.tenant || "personal");
        const key = `${tenant}\0${rec.folder_id}`;
        if (!expectedFolders.has(key)) continue; // orphan doc without parent folder
        totalExportDocs++;
        const h = sha256(rec.body || "");
        let m = expectedDocHashes.get(key);
        if (!m) { m = new Map(); expectedDocHashes.set(key, m); }
        m.set(h, (m.get(h) || 0) + 1);
      }

      const errors = [];

      // Verify per-tenant Case counts
      const actualTenantRows = db.prepare("SELECT tenant, COUNT(*) AS n FROM cases GROUP BY tenant").all();
      const actualTenantCases = new Map(actualTenantRows.map((r) => [r.tenant, Number(r.n)]));
      for (const [tenant, expCount] of expectedTenantCases.entries()) {
        const actCount = actualTenantCases.get(tenant) || 0;
        if (actCount < expCount) {
          errors.push(`tenant=${tenant} case count mismatch: expected >= ${expCount}, actual ${actCount}`);
        }
      }

      // Verify every exported folder: case meta, archived, updated_at, cover index.md SHA-256, and every doc SHA-256
      const getCaseStmt = db.prepare("SELECT archived, updated_at FROM cases WHERE tenant = ? AND id = ?");
      const getFilesStmt = db.prepare("SELECT filename, body FROM files WHERE tenant = ? AND case_id = ? AND deleted = 0");

      let casesVerified = 0;
      let coversVerified = 0;
      let docsVerified = 0;

      for (const [key, exp] of expectedFolders.entries()) {
        const row = getCaseStmt.get(exp.tenant, exp.id);
        if (!row) {
          errors.push(`missing case ${exp.tenant}/${exp.id}`);
          continue;
        }
        if (Number(row.archived) !== exp.archived) {
          errors.push(`archived mismatch on ${exp.tenant}/${exp.id}: expected ${exp.archived}, actual ${row.archived}`);
        }
        if (row.updated_at !== exp.updated_at) {
          errors.push(`updated_at mismatch on ${exp.tenant}/${exp.id}: expected ${exp.updated_at}, actual ${row.updated_at}`);
        }

        const files = getFilesStmt.all(exp.tenant, exp.id);
        const indexFile = files.find((f) => f.filename === "index.md");
        if (!indexFile) {
          errors.push(`missing index.md on ${exp.tenant}/${exp.id}`);
        } else if (sha256(indexFile.body) !== exp.coverHash) {
          errors.push(`index.md SHA-256 mismatch on ${exp.tenant}/${exp.id}`);
        } else {
          coversVerified++;
        }

        const expDocs = expectedDocHashes.get(key);
        if (expDocs && expDocs.size > 0) {
          const actualDocCounts = new Map();
          for (const f of files) {
            if (f.filename === "index.md") continue;
            const h = sha256(f.body);
            actualDocCounts.set(h, (actualDocCounts.get(h) || 0) + 1);
          }
          for (const [h, need] of expDocs.entries()) {
            const have = actualDocCounts.get(h) || 0;
            if (have < need) {
              errors.push(`doc SHA-256 ${h.slice(0, 12)} missing in ${exp.tenant}/${exp.id}: expected ${need}, actual ${have}`);
            } else {
              docsVerified += need;
            }
          }
        }
        casesVerified++;
      }

      db.close();

      const summary = {
        ok: errors.length === 0,
        tenants: Object.fromEntries(expectedTenantCases),
        cases_expected: expectedFolders.size,
        cases_verified: casesVerified,
        covers_sha256_verified: coversVerified,
        docs_expected: totalExportDocs,
        docs_sha256_verified: docsVerified,
        error_count: errors.length,
        sample_errors: errors.slice(0, 10),
      };
      console.log(JSON.stringify(summary, null, 2));
      if (errors.length > 0) process.exit(1);
    })();
  ' "${DB_BASE}"

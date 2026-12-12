#!/usr/bin/env bash
set -euo pipefail

# Executable byte-level verification gate for docstore -> Folio migration (spec/testing.md §3.3).
# Compares a streaming NDJSON export against a migrated Folio SQLite database inside an air-gapped
# container (--network=none) and exits non-zero on ANY discrepancy in:
#   - Bidirectional per-tenant set equality and exact Case counts (no missing or extra tenants/Cases)
#   - Orphan docs in source export (fails by default unless ALLOW_ORPHAN_DOCS=1 is explicitly set)
#   - Exact status -> archived mapping (completed/archived => 1, active/paused => 0)
#   - Exact historical UTC-normalized updated_at on every Case AND every migrated file
#   - Exact bidirectional filename set equality per Case (no missing, swapped, or extra files)
#   - Exact per-filename SHA-256 content parity for every index.md cover AND every migrated doc
#
# Usage:
#   bash deploy/verify-migration.sh <export.ndjson> <folio.db> [folio-image]

EXPORT_FILE="${1:-}"
DB_FILE="${2:-}"
IMAGE="${3:-folio-server:latest}"
ALLOW_ORPHAN_DOCS="${ALLOW_ORPHAN_DOCS:-0}"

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
  -e ALLOW_ORPHAN_DOCS="${ALLOW_ORPHAN_DOCS}" \
  -v "${EXPORT_ABS}:/verify/export.ndjson:ro" \
  -v "${DB_DIR}:/verify/dbdir" \
  "${IMAGE}" \
  node -e '
    const fs = require("node:fs");
    const readline = require("node:readline");
    const crypto = require("node:crypto");
    const { DatabaseSync } = require("node:sqlite");

    const INDEX_FILENAME = "index.md";
    const GOLDEN_ORDER_FILENAME = "golden-order.md";
    const HISTORY_FILENAME = "history.md";

    const sha256 = (s) => crypto.createHash("sha256").update(s || "", "utf8").digest("hex");
    const utf8Bytes = (s) => Buffer.byteLength(s, "utf8");

    function normalizeIso(raw, fallback = "1970-01-01T00:00:00.000Z") {
      if (raw === undefined || raw === null || raw === "") return fallback;
      if (typeof raw !== "string") {
        throw new Error(`Invalid timestamp type in export: ${typeof raw}`);
      }
      const ms = Date.parse(raw);
      if (Number.isNaN(ms)) {
        throw new Error(`Invalid timestamp "${raw}" in export`);
      }
      return new Date(ms).toISOString();
    }

    function isCleanFlatDocTitle(title) {
      return (
        title.length > 0 &&
        title.length <= 255 &&
        utf8Bytes(title) <= 255 &&
        title !== "." &&
        title !== ".." &&
        !title.includes("/") &&
        !title.includes("\\") &&
        !/[\x00-\x1f\x7f]/.test(title) &&
        title !== INDEX_FILENAME
      );
    }

    function sanitizeFlatSegment(raw) {
      return raw
        .replaceAll("/", "__")
        .replaceAll("\\", "_")
        .replace(/[\x00-\x1f\x7f]/g, "_");
    }

    function trimToMaxUtf8Bytes(s, maxBytes) {
      if (utf8Bytes(s) <= maxBytes) return s;
      const buf = Buffer.from(s, "utf8");
      let end = maxBytes;
      while (end > 0 && (buf[end] & 0xc0) === 0x80) end -= 1;
      return buf.subarray(0, end).toString("utf8");
    }

    function disambiguateFilename(base, used) {
      const safeBase = trimToMaxUtf8Bytes(base, 255);
      if (!used.has(safeBase) && safeBase !== "." && safeBase !== ".." && safeBase.length > 0) {
        return safeBase;
      }
      const dotIdx = safeBase.lastIndexOf(".");
      const hasExt = dotIdx > 0 && dotIdx < safeBase.length - 1;
      const stem = hasExt ? safeBase.slice(0, dotIdx) : safeBase;
      const ext = hasExt ? safeBase.slice(dotIdx) : "";
      for (let n = 2; n < 10_000; n++) {
        const suffix = `__dup${n}${ext}`;
        const maxStemBytes = Math.max(1, 255 - utf8Bytes(suffix));
        const candidate = `${trimToMaxUtf8Bytes(stem, maxStemBytes)}${suffix}`;
        if (!used.has(candidate)) return candidate;
      }
      throw new Error(`Could not disambiguate filename ${base}`);
    }

    (async () => {
      const allowOrphans = process.env.ALLOW_ORPHAN_DOCS === "1";
      const dbPath = `/verify/dbdir/${process.argv[1]}`;
      const db = new DatabaseSync(dbPath, { readOnly: true });

      // Pass 1: Collect folders & pre-reserve clean flat filenames (exact mirror of migrateDocstoreNdjsonFile)
      const expectedFolders = new Map(); // tenant\0id -> { tenant, id, archived, created_at, updated_at, files: Map<filename, { hash, updated_at }> }
      const reservedFlatByCase = new Map();
      const writtenByCase = new Map();
      const expectedTenantCases = new Map();

      const rl1 = readline.createInterface({ input: fs.createReadStream("/verify/export.ndjson", "utf8"), crlfDelay: Infinity });
      for await (const line of rl1) {
        if (!line.trim()) continue;
        const rec = JSON.parse(line);
        const tenant = String(rec.tenant || "personal");
        if (rec.kind === "folder") {
          const key = `${tenant}\0${rec.id}`;
          if (!expectedFolders.has(key)) {
            const createdAt = normalizeIso(rec.created_at);
            const updatedAt = normalizeIso(rec.updated_at, createdAt);
            const filesMap = new Map([
              [INDEX_FILENAME, { hash: sha256(rec.body || ""), updated_at: updatedAt }],
              [GOLDEN_ORDER_FILENAME, { hash: sha256(""), updated_at: updatedAt }],
              [HISTORY_FILENAME, { hash: sha256(""), updated_at: updatedAt }],
            ]);
            expectedFolders.set(key, {
              tenant,
              id: rec.id,
              archived: rec.status === "archived" || rec.status === "completed" ? 1 : 0,
              created_at: createdAt,
              updated_at: updatedAt,
              files: filesMap,
            });
            if (!reservedFlatByCase.has(key)) reservedFlatByCase.set(key, new Set([INDEX_FILENAME]));
            writtenByCase.set(key, new Set([INDEX_FILENAME]));
            expectedTenantCases.set(tenant, (expectedTenantCases.get(tenant) || 0) + 1);
          }
        } else if (rec.kind === "doc") {
          const key = `${tenant}\0${rec.folder_id}`;
          if (isCleanFlatDocTitle(String(rec.title || ""))) {
            let s = reservedFlatByCase.get(key);
            if (!s) { s = new Set([INDEX_FILENAME]); reservedFlatByCase.set(key, s); }
            s.add(rec.title);
          }
        }
      }

      if (expectedFolders.size === 0) {
        console.error("[verify-migration] FAIL: export contains 0 folders");
        process.exit(1);
      }

      // Pass 2: Resolve exact target filename, SHA-256, and updated_at for every doc
      let totalExportDocs = 0;
      const orphanDocs = [];
      const rl2 = readline.createInterface({ input: fs.createReadStream("/verify/export.ndjson", "utf8"), crlfDelay: Infinity });
      for await (const line of rl2) {
        if (!line.trim()) continue;
        const rec = JSON.parse(line);
        if (rec.kind !== "doc") continue;
        const tenant = String(rec.tenant || "personal");
        const key = `${tenant}\0${rec.folder_id}`;
        const folder = expectedFolders.get(key);
        if (!folder) {
          orphanDocs.push(`${tenant}/${rec.folder_id}/${rec.title}`);
          continue;
        }
        totalExportDocs++;
        const reserved = reservedFlatByCase.get(key);
        const written = writtenByCase.get(key);
        const rawTitle = String(rec.title || "");
        let filename;
        if (isCleanFlatDocTitle(rawTitle) && !written.has(rawTitle)) {
          filename = rawTitle;
          written.add(filename);
        } else {
          const flattened = sanitizeFlatSegment(rawTitle || "unnamed.md");
          filename = disambiguateFilename(flattened, reserved);
          reserved.add(filename);
          written.add(filename);
        }
        folder.files.set(filename, {
          hash: sha256(rec.body || ""),
          updated_at: normalizeIso(rec.updated_at, folder.updated_at),
        });
      }

      const errors = [];

      if (orphanDocs.length > 0 && !allowOrphans) {
        errors.push(`found ${orphanDocs.length} orphan doc(s) without parent folder (set ALLOW_ORPHAN_DOCS=1 if expected from soft-deleted legacy folders): ${orphanDocs.slice(0, 5).join(", ")}`);
      }

      // Bidirectional tenant & per-tenant exact Case count verification
      const actualTenantRows = db
        .prepare("SELECT tenant, COUNT(*) AS n FROM entries WHERE namespace = 'case' AND deleted_at IS NULL GROUP BY tenant")
        .all();
      const actualTenantCases = new Map(actualTenantRows.map((r) => [r.tenant, Number(r.n)]));
      const allTenants = new Set([...expectedTenantCases.keys(), ...actualTenantCases.keys()]);
      for (const tenant of allTenants) {
        const expCount = expectedTenantCases.get(tenant) || 0;
        const actCount = actualTenantCases.get(tenant) || 0;
        if (actCount !== expCount) {
          errors.push(`tenant=${tenant} exact case count mismatch: expected ${expCount}, actual ${actCount}`);
        }
      }

      // Bidirectional Case ID set verification + per-file exact filename, SHA-256, and updated_at verification
      const actualCaseRows = db
        .prepare("SELECT tenant, id, archived, updated_at FROM entries WHERE namespace = 'case' AND deleted_at IS NULL")
        .all();
      const actualCaseMap = new Map(actualCaseRows.map((r) => [`${r.tenant}\0${r.id}`, r]));
      for (const key of actualCaseMap.keys()) {
        if (!expectedFolders.has(key)) {
          errors.push(`unexpected extra case in target DB: ${key.replace("\0", "/")}`);
        }
      }

      const getFilesStmt = db.prepare(
        "SELECT filename, body, updated_at FROM files WHERE tenant = ? AND namespace = 'case' AND entry_id = ? AND deleted_at IS NULL",
      );
      let casesVerified = 0;
      let filesVerified = 0;

      for (const [key, exp] of expectedFolders.entries()) {
        const row = actualCaseMap.get(key);
        if (!row) {
          errors.push(`missing case ${exp.tenant}/${exp.id}`);
          continue;
        }
        if (Number(row.archived) !== exp.archived) {
          errors.push(`archived mismatch on ${exp.tenant}/${exp.id}: expected ${exp.archived}, actual ${row.archived}`);
        }
        if (row.updated_at !== exp.updated_at) {
          errors.push(`case updated_at mismatch on ${exp.tenant}/${exp.id}: expected ${exp.updated_at}, actual ${row.updated_at}`);
        }

        const actualFiles = getFilesStmt.all(exp.tenant, exp.id);
        const actualFileMap = new Map(actualFiles.map((f) => [f.filename, f]));

        for (const actualName of actualFileMap.keys()) {
          if (!exp.files.has(actualName)) {
            errors.push(`unexpected extra file ${exp.tenant}/${exp.id}/${actualName}`);
          }
        }

        for (const [filename, expFile] of exp.files.entries()) {
          const actFile = actualFileMap.get(filename);
          if (!actFile) {
            errors.push(`missing file ${exp.tenant}/${exp.id}/${filename}`);
            continue;
          }
          if (sha256(actFile.body) !== expFile.hash) {
            errors.push(`SHA-256 mismatch on ${exp.tenant}/${exp.id}/${filename}`);
            continue;
          }
          if (actFile.updated_at !== expFile.updated_at) {
            errors.push(`file updated_at mismatch on ${exp.tenant}/${exp.id}/${filename}: expected ${expFile.updated_at}, actual ${actFile.updated_at}`);
            continue;
          }
          filesVerified++;
        }
        casesVerified++;
      }

      db.close();

      const summary = {
        ok: errors.length === 0,
        tenants_expected: Object.fromEntries(expectedTenantCases),
        tenants_actual: Object.fromEntries(actualTenantCases),
        cases_expected: expectedFolders.size,
        cases_verified: casesVerified,
        docs_in_cases: totalExportDocs,
        orphan_docs_count: orphanDocs.length,
        files_verified: filesVerified,
        error_count: errors.length,
        sample_errors: errors.slice(0, 10),
      };
      console.log(JSON.stringify(summary, null, 2));
      if (errors.length > 0) process.exit(1);
    })();
  ' "${DB_BASE}"

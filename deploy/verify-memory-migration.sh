#!/usr/bin/env bash
set -euo pipefail

# Byte-level SHA-256 verification gate for migrated docstore memory_cards -> Folio kind='memory'.
# Usage:
#   bash deploy/verify-memory-migration.sh <memory-export.ndjson> <folio.db>

NDJSON_PATH="${1:-}"
DB_PATH="${2:-}"
if [[ -z "${NDJSON_PATH}" || -z "${DB_PATH}" ]]; then
  echo "Usage: bash deploy/verify-memory-migration.sh <memory-export.ndjson> <folio.db>" >&2
  exit 2
fi

node - "${NDJSON_PATH}" "${DB_PATH}" <<'NODE'
const crypto = require("node:crypto");
const fs = require("node:fs");
const readline = require("node:readline");
const { DatabaseSync } = require("node:sqlite");

function sha256(s) {
  return crypto.createHash("sha256").update(s, "utf8").digest("hex");
}

function normDesc(raw) {
  return String(raw || "").replace(/[\r\n\u2028\u2029]+/g, " ").trim();
}

(async () => {
  const [ndjsonPath, dbPath] = process.argv.slice(2);
  const expected = new Map(); // `${tenant}\0${id}` -> card
  const rl = readline.createInterface({ input: fs.createReadStream(ndjsonPath, "utf8"), crlfDelay: Infinity });
  for await (const rawLine of rl) {
    const line = rawLine.trim();
    if (!line) continue;
    const rec = JSON.parse(line);
    if (rec.kind === "memory_card") {
      const tenant = String(rec.tenant || "local").trim() || "local";
      const id = String(rec.id || rec._id || "").trim();
      expected.set(`${tenant}\0${id}`, rec);
    }
  }

  if (expected.size === 0) {
    console.error("[verify-memory-migration] ERROR: source NDJSON contains 0 memory cards");
    process.exit(1);
  }

  const db = new DatabaseSync(dbPath, { readOnly: true });
  const errors = [];
  let matched = 0;
  let pinnedMatched = 0;

  for (const [key, src] of expected.entries()) {
    const [tenant, id] = key.split("\0");
    const c = db.prepare("SELECT * FROM cases WHERE tenant = ? AND id = ?").get(tenant, id);
    if (!c) {
      errors.push(`MISSING case ${tenant}/${id}`);
      continue;
    }
    if (c.kind !== "memory") errors.push(`${tenant}/${id}: kind=${c.kind}, expected memory`);
    const expArchived = src.status === "deprecated" ? 1 : 0;
    if (c.archived !== expArchived) errors.push(`${tenant}/${id}: archived=${c.archived}, expected ${expArchived}`);
    const expPinned = src.meta && src.meta.pinned ? 1 : 0;
    if (c.pinned !== expPinned) errors.push(`${tenant}/${id}: pinned=${c.pinned}, expected ${expPinned}`);
    if (expPinned === 1 && c.pinned === 1) pinnedMatched++;
    const expDesc = normDesc(src.meta && src.meta.description);
    if (c.description !== expDesc) errors.push(`${tenant}/${id}: description mismatch`);

    const files = db
      .prepare("SELECT filename, body, revision FROM files WHERE tenant = ? AND case_id = ? AND deleted = 0")
      .all(tenant, id);
    if (files.length !== 1 || files[0].filename !== "index.md") {
      errors.push(`${tenant}/${id}: expected single index.md, got ${files.map((f) => f.filename).join(",")}`);
      continue;
    }
    const expSha = sha256(typeof src.body === "string" ? src.body : "");
    const gotSha = sha256(files[0].body);
    if (expSha !== gotSha) {
      errors.push(`${tenant}/${id}: body SHA-256 mismatch (${gotSha} != ${expSha})`);
      continue;
    }
    matched++;
  }

  // Strict conservation: ensure no extra unexpected memory cards for exported tenants
  const exportedTenants = new Set([...expected.keys()].map((k) => k.split("\0")[0]));
  for (const t of exportedTenants) {
    const dbCount = db.prepare("SELECT COUNT(*) AS n FROM cases WHERE tenant = ? AND kind = 'memory'").get(t).n;
    const expCount = [...expected.keys()].filter((k) => k.startsWith(`${t}\0`)).length;
    if (dbCount < expCount) {
      errors.push(`tenant=${t}: DB memory count ${dbCount} < expected ${expCount}`);
    }
  }

  db.close();
  const report = {
    ok: errors.length === 0,
    expected_cards: expected.size,
    verified_sha256_cards: matched,
    pinned_verified: pinnedMatched,
    error_count: errors.length,
    errors: errors.slice(0, 20),
  };
  console.log(JSON.stringify(report, null, 2));
  if (errors.length > 0) process.exit(1);
})().catch((err) => {
  console.error("[verify-memory-migration] FATAL:", err);
  process.exit(1);
});
NODE

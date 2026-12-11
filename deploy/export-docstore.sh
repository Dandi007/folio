#!/usr/bin/env bash
set -euo pipefail

# Read-only streaming NDJSON exporter from legacy docstore MongoDB (wf_folders + wf_docs).
#
# Safety guarantees:
#   - Strictly READ-ONLY: only executes `.find(...)` cursor iteration against MongoDB.
#   - Streams one JSON record per line (NDJSON) so multi-GB datasets never hit V8 string length limits.
#   - Never modifies or deletes any collection in the source docstore database.
#
# Usage:
#   # Option A: Direct host mongosh
#   DOCSTORE_MONGO_URI="mongodb://127.0.0.1:27017/docstore" bash deploy/export-docstore.sh /tmp/docstore-export.ndjson
#
#   # Option B: Via existing MongoDB Docker container
#   MONGO_CONTAINER="docstore-mongo-1" DOCSTORE_DB="docstore" bash deploy/export-docstore.sh /tmp/docstore-export.ndjson

OUT_FILE="${1:-}"
if [[ -z "${OUT_FILE}" ]]; then
  echo "Usage: bash deploy/export-docstore.sh <output.ndjson>" >&2
  exit 2
fi

DOCSTORE_DB="${DOCSTORE_DB:-docstore}"
DOCSTORE_MONGO_URI="${DOCSTORE_MONGO_URI:-mongodb://127.0.0.1:27017/${DOCSTORE_DB}}"

JS_QUERY='
const toIso = (v) => (v instanceof Date ? v.toISOString() : (v ? String(v) : new Date(0).toISOString()));
const aliveQuery = { $or: [{ deleted_at: null }, { deleted_at: { $exists: false } }] };

db.getCollection("wf_folders").find(aliveQuery).forEach((f) => {
  print(JSON.stringify({
    kind: "folder",
    id: String(f._id),
    tenant: String(f.tenant || "personal"),
    title: String(f.title || f._id),
    status: String(f.status || "active"),
    tags: Array.isArray(f.tags) ? f.tags.map(String) : [],
    revision: Number.isInteger(f.revision) ? f.revision : 1,
    created_at: toIso(f.created_at),
    updated_at: toIso(f.updated_at),
    created_by: String(f.created_by || "migration"),
    updated_by: String(f.updated_by || f.created_by || "migration"),
    body: typeof f.body === "string" ? f.body : "",
  }));
});

db.getCollection("wf_docs").find(aliveQuery).forEach((d) => {
  print(JSON.stringify({
    kind: "doc",
    folder_id: String((d.meta && d.meta.folder_id) || String(d._id).split("/")[0]),
    tenant: String(d.tenant || "personal"),
    title: String(d.title || ""),
    revision: Number.isInteger(d.revision) ? d.revision : 1,
    created_at: toIso(d.created_at),
    updated_at: toIso(d.updated_at),
    created_by: String(d.created_by || "migration"),
    updated_by: String(d.updated_by || d.created_by || "migration"),
    body: typeof d.body === "string" ? d.body : "",
  }));
});
'

mkdir -p "$(dirname "${OUT_FILE}")"

if [[ -n "${MONGO_CONTAINER:-}" ]]; then
  docker exec -i "${MONGO_CONTAINER}" mongosh --quiet "${DOCSTORE_DB}" --eval "${JS_QUERY}" > "${OUT_FILE}"
else
  mongosh --quiet "${DOCSTORE_MONGO_URI}" --eval "${JS_QUERY}" > "${OUT_FILE}"
fi

node -e '
  const fs = require("node:fs");
  const readline = require("node:readline");
  (async () => {
    let folders = 0, docs = 0;
    const tenants = new Set();
    const rl = readline.createInterface({ input: fs.createReadStream(process.argv[1], "utf8"), crlfDelay: Infinity });
    for await (const line of rl) {
      if (!line.trim()) continue;
      const obj = JSON.parse(line);
      if (obj.kind === "folder") { folders++; tenants.add(obj.tenant); }
      else if (obj.kind === "doc") { docs++; }
    }
    const mb = (fs.statSync(process.argv[1]).size / 1024 / 1024).toFixed(2);
    console.log(`[export-docstore] OK: file=${process.argv[1]} size=${mb}MB folders=${folders} docs=${docs} tenants=${[...tenants].join(",")}`);
  })();
' "${OUT_FILE}"

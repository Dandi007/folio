#!/usr/bin/env bash
set -euo pipefail

# Read-only streaming NDJSON exporter from legacy docstore MongoDB (wf_folders + wf_docs).
#
# Safety guarantees:
#   - Strictly READ-ONLY: only executes `.find(...)` cursor iteration against MongoDB.
#   - Sets `umask 077` and writes atomically to a 0600 temp file, replacing the target ONLY
#     after NDJSON validation succeeds (failed reruns never truncate an existing snapshot).
#   - Refuses empty snapshots (folders=0) unless ALLOW_EMPTY_EXPORT=1 is explicitly set.
#   - Streams one JSON record per line (NDJSON) so multi-GB datasets never hit V8 string limits.
#
# Usage:
#   # Option A: Direct host mongosh (always export to a private 0700 directory OUTSIDE the git repo)
#   DOCSTORE_MONGO_URI="mongodb://127.0.0.1:27017/docstore" bash deploy/export-docstore.sh "${HOME}/.local/share/folio-migration/docstore-export.ndjson"
#
#   # Option B: Via existing MongoDB Docker container
#   MONGO_CONTAINER="docstore-mongo-1" DOCSTORE_DB="docstore" bash deploy/export-docstore.sh "${HOME}/.local/share/folio-migration/docstore-export.ndjson"

umask 077

OUT_FILE="${1:-}"
if [[ -z "${OUT_FILE}" ]]; then
  echo "Usage: bash deploy/export-docstore.sh <output.ndjson>" >&2
  exit 2
fi

DOCSTORE_DB="${DOCSTORE_DB:-docstore}"
DOCSTORE_MONGO_URI="${DOCSTORE_MONGO_URI:-mongodb://127.0.0.1:27017/${DOCSTORE_DB}}"
ALLOW_EMPTY_EXPORT="${ALLOW_EMPTY_EXPORT:-0}"

OUT_DIR="$(dirname "${OUT_FILE}")"
if [[ "${OUT_DIR}" == "/tmp" || "${OUT_DIR}" == "/var/tmp" || "${OUT_DIR}" == "/" ]]; then
  echo "[export-docstore] ERROR: refusing to export directly into shared directory '${OUT_DIR}'. Use a private 0700 directory outside the git repo." >&2
  exit 2
fi
mkdir -m 0700 -p "${OUT_DIR}"
chmod 0700 "${OUT_DIR}"
TMP_FILE="$(mktemp "${OUT_DIR}/.export.XXXXXX")"
chmod 600 "${TMP_FILE}"
cleanup() {
  rm -f "${TMP_FILE}"
}
trap cleanup EXIT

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

if [[ -n "${MONGO_CONTAINER:-}" ]]; then
  docker exec -i "${MONGO_CONTAINER}" mongosh --quiet "${DOCSTORE_DB}" --eval "${JS_QUERY}" > "${TMP_FILE}"
else
  mongosh --quiet "${DOCSTORE_MONGO_URI}" --eval "${JS_QUERY}" > "${TMP_FILE}"
fi

ALLOW_EMPTY_EXPORT="${ALLOW_EMPTY_EXPORT}" node -e '
  const fs = require("node:fs");
  const readline = require("node:readline");
  (async () => {
    const file = process.argv[1];
    const allowEmpty = process.env.ALLOW_EMPTY_EXPORT === "1";
    let folders = 0, docs = 0, lineNo = 0;
    const perTenant = new Map();
    const rl = readline.createInterface({ input: fs.createReadStream(file, "utf8"), crlfDelay: Infinity });
    for await (const line of rl) {
      lineNo++;
      if (!line.trim()) continue;
      let obj;
      try {
        obj = JSON.parse(line);
      } catch (err) {
        console.error(`[export-docstore] ERROR: malformed JSON at line ${lineNo}: ${err.message}`);
        process.exit(1);
      }
      if (obj.kind === "folder") {
        folders++;
        const t = String(obj.tenant || "personal");
        perTenant.set(t, (perTenant.get(t) || 0) + 1);
      } else if (obj.kind === "doc") {
        docs++;
      } else {
        console.error(`[export-docstore] ERROR: unexpected record kind at line ${lineNo}: ${String(obj.kind)}`);
        process.exit(1);
      }
    }
    if (folders === 0 && !allowEmpty) {
      console.error("[export-docstore] ERROR: exported 0 folders (wrong DOCSTORE_DB or empty source?). Set ALLOW_EMPTY_EXPORT=1 to override.");
      process.exit(1);
    }
    const mb = (fs.statSync(file).size / 1024 / 1024).toFixed(2);
    const tenantSummary = [...perTenant.entries()].map(([t, n]) => `${t}=${n}`).join(",");
    console.log(`[export-docstore] OK: size=${mb}MB folders=${folders} docs=${docs} tenants={${tenantSummary}}`);
  })();
' "${TMP_FILE}"

mv -f "${TMP_FILE}" "${OUT_FILE}"
trap - EXIT
echo "[export-docstore] Saved atomically (mode 0600): ${OUT_FILE}"

#!/usr/bin/env bash
set -euo pipefail

# Read-only streaming NDJSON exporter from legacy docstore MongoDB (memory_cards + versions).
#
# Safety guarantees:
#   - Strictly READ-ONLY: only executes `.find(...)` cursor iteration against MongoDB.
#   - Sets `umask 077` and writes atomically to a 0600 temp file outside shared dirs.
#   - Refuses empty snapshots (cards=0) unless ALLOW_EMPTY_EXPORT=1 is explicitly set.
#
# Usage:
#   MONGO_CONTAINER="docstore-mongo-1" DOCSTORE_DB="docstore" \
#     bash deploy/export-memory.sh "${HOME}/.local/share/folio-migration/memory-export.ndjson"

umask 077

OUT_FILE="${1:-}"
if [[ -z "${OUT_FILE}" ]]; then
  echo "Usage: bash deploy/export-memory.sh <output.ndjson>" >&2
  exit 2
fi

DOCSTORE_DB="${DOCSTORE_DB:-docstore}"
DOCSTORE_MONGO_URI="${DOCSTORE_MONGO_URI:-mongodb://127.0.0.1:27017/${DOCSTORE_DB}}"
ALLOW_EMPTY_EXPORT="${ALLOW_EMPTY_EXPORT:-0}"

OUT_DIR="$(dirname "${OUT_FILE}")"
if [[ "${OUT_DIR}" == "/tmp" || "${OUT_DIR}" == "/var/tmp" || "${OUT_DIR}" == "/" ]]; then
  echo "[export-memory] ERROR: refusing to export directly into shared directory '${OUT_DIR}'. Use a private 0700 directory outside the git repo." >&2
  exit 2
fi
mkdir -m 0700 -p "${OUT_DIR}"
chmod 0700 "${OUT_DIR}"
TMP_FILE="$(mktemp "${OUT_DIR}/.export-memory.XXXXXX")"
chmod 600 "${TMP_FILE}"
cleanup() {
  rm -f "${TMP_FILE}"
}
trap cleanup EXIT

JS_QUERY='
const toIso = (v) => (v instanceof Date ? v.toISOString() : (v ? String(v) : new Date(0).toISOString()));
const aliveQuery = { $or: [{ deleted_at: null }, { deleted_at: { $exists: false } }] };

db.getCollection("memory_cards").find(aliveQuery).forEach((m) => {
  print(JSON.stringify({
    kind: "memory_card",
    id: String(m._id),
    tenant: String(m.tenant || "local"),
    title: String(m.title || m._id),
    status: String(m.status || "active"),
    tags: Array.isArray(m.tags) ? m.tags.map(String) : [],
    revision: Number.isInteger(m.revision) ? m.revision : 1,
    created_at: toIso(m.created_at),
    updated_at: toIso(m.updated_at),
    created_by: String(m.created_by || "import"),
    updated_by: String(m.updated_by || m.created_by || "import"),
    meta: {
      description: m.meta && typeof m.meta.description === "string" ? m.meta.description : "",
      type: m.meta && typeof m.meta.type === "string" ? m.meta.type : null,
      pinned: Boolean(m.meta && m.meta.pinned),
      last_verified: m.meta && typeof m.meta.last_verified === "string" ? m.meta.last_verified : null,
    },
    body: typeof m.body === "string" ? m.body : "",
  }));
});

db.getCollection("versions").find({ collection: "memory_cards" }).forEach((v) => {
  print(JSON.stringify({
    kind: "memory_version",
    doc_id: String(v.doc_id || ""),
    tenant: String(v.tenant || "local"),
    revision: Number.isInteger(v.revision) ? v.revision : 1,
    actor: String(v.actor || "import"),
    at: toIso(v.at),
    snapshot: {
      body: v.snapshot && typeof v.snapshot.body === "string" ? v.snapshot.body : null,
      updated_at: v.snapshot && v.snapshot.updated_at ? toIso(v.snapshot.updated_at) : null,
      updated_by: v.snapshot && typeof v.snapshot.updated_by === "string" ? v.snapshot.updated_by : null,
    },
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
    let cards = 0, versions = 0, pinned = 0, lineNo = 0;
    const perTenant = new Map();
    const rl = readline.createInterface({ input: fs.createReadStream(file, "utf8"), crlfDelay: Infinity });
    for await (const line of rl) {
      lineNo++;
      if (!line.trim()) continue;
      let rec;
      try {
        rec = JSON.parse(line);
      } catch (err) {
        console.error(`[export-memory] ERROR: invalid JSON at line ${lineNo}: ${err.message}`);
        process.exit(1);
      }
      if (rec.kind === "memory_card") {
        cards++;
        if (rec.meta && rec.meta.pinned) pinned++;
        perTenant.set(rec.tenant || "local", (perTenant.get(rec.tenant || "local") || 0) + 1);
      } else if (rec.kind === "memory_version") {
        versions++;
      } else {
        console.error(`[export-memory] ERROR: unexpected kind at line ${lineNo}: ${rec.kind}`);
        process.exit(1);
      }
    }
    if (cards === 0 && !allowEmpty) {
      console.error("[export-memory] ERROR: exported 0 memory cards (set ALLOW_EMPTY_EXPORT=1 to override)");
      process.exit(1);
    }
    const tenants = Object.fromEntries([...perTenant.entries()].sort());
    console.log(JSON.stringify({ ok: true, cards, pinned, versions, tenants }));
  })().catch((err) => {
    console.error("[export-memory] ERROR:", err);
    process.exit(1);
  });
' "${TMP_FILE}"

mv -f "${TMP_FILE}" "${OUT_FILE}"
chmod 600 "${OUT_FILE}"
echo "[export-memory] OK: wrote ${OUT_FILE} (mode 0600)"

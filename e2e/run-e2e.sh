#!/usr/bin/env bash
set -euo pipefail

# Pure Docker isolated E2E orchestrator for Folio.
# Usage:
#   bash e2e/run-e2e.sh [all|core|restart|migrate|stdio]
#
# Guarantees:
#   - Isolated project name & internal Docker network per run (safe for parallel worktrees).
#   - No host ports published; tests talk only through container network or isolated stdio.
#   - Captures server logs into $E2E_OUT on failure.
#   - Always tears down containers, networks, and volumes via trap.

MODE="${1:-all}"
REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
COMPOSE_FILE="${REPO_ROOT}/e2e/docker-compose.e2e.yml"
RUN_ID="$(date +%Y%m%d-%H%M%S)-$$-$RANDOM"
PROJECT_BASE="folio-e2e-${RUN_ID}"
SERVER_IMAGE="folio-server:e2e-${RUN_ID}"
E2E_IMAGE="folio-e2e-runner:e2e-${RUN_ID}"
E2E_OUT_BASE="${E2E_OUT:-/tmp/folio-e2e}"
mkdir -p "${E2E_OUT_BASE}"
RUN_OUT="$(mktemp -d "${E2E_OUT_BASE%/}/run-${RUN_ID}-XXXXXX")"

ACTIVE_PROJECTS=()

cleanup() {
  local exit_code=$?
  for proj in "${ACTIVE_PROJECTS[@]:-}"; do
    if [[ -n "${proj}" ]]; then
      if [[ "${exit_code}" -ne 0 ]]; then
        docker compose -p "${proj}" -f "${COMPOSE_FILE}" logs --no-color > "${RUN_OUT}/${proj}.logs.txt" 2>&1 || true
      fi
      docker compose -p "${proj}" -f "${COMPOSE_FILE}" --profile runner --profile postgres --profile s3 down -v --remove-orphans >/dev/null 2>&1 || true
    fi
  done
  docker image rm -f "${E2E_IMAGE}" "${SERVER_IMAGE}" >/dev/null 2>&1 || true
  if [[ "${exit_code}" -ne 0 ]]; then
    echo ""
    echo "[e2e] FAILED (exit=${exit_code}). Diagnostic logs saved to: ${RUN_OUT}"
  else
    rm -rf "${RUN_OUT}"
    echo ""
    echo "[e2e] ALL SELECTED PHASES PASSED (${MODE})."
  fi
  exit "${exit_code}"
}
trap cleanup EXIT

export FOLIO_SERVER_IMAGE="${SERVER_IMAGE}"
export FOLIO_E2E_IMAGE="${E2E_IMAGE}"

# Forward optional proxy / npm registry to docker build ONLY (runtime containers stay on internal: true isolated network).
BUILD_ARGS=()
if [[ ${E2E_OFFLINE:-} == 1 ]]; then
  BUILD_ARGS+=(--network=none --pull=false --build-arg OFFLINE=1
    --build-arg MAIN_BASE=nucci/folio-main:offline --build-arg TEST_BASE=nucci/folio-tests:offline)
  export E2E_RUSTFS_IMAGE=nucci/rustfs:0f84a400345d
elif [[ -n "${NPM_REGISTRY:-}" ]]; then
  BUILD_ARGS+=(--build-arg "NPM_REGISTRY=${NPM_REGISTRY}")
fi
if [[ ${E2E_OFFLINE:-} != 1 && ( -n "${HTTP_PROXY:-}" || -n "${HTTPS_PROXY:-}" ) ]]; then
  BUILD_ARGS+=(--network=host)
  [[ -n "${HTTP_PROXY:-}" ]] && BUILD_ARGS+=(--build-arg "HTTP_PROXY=${HTTP_PROXY}")
  [[ -n "${HTTPS_PROXY:-}" ]] && BUILD_ARGS+=(--build-arg "HTTPS_PROXY=${HTTPS_PROXY}")
  [[ -n "${NO_PROXY:-}" ]] && BUILD_ARGS+=(--build-arg "NO_PROXY=${NO_PROXY}")
fi

echo "[e2e] Building isolated production server image (${SERVER_IMAGE})..."
docker build "${BUILD_ARGS[@]}" -t "${SERVER_IMAGE}" -f "${REPO_ROOT}/server/Dockerfile" "${REPO_ROOT}/server"

echo "[e2e] Building pure black-box E2E runner image (${E2E_IMAGE})..."
docker build "${BUILD_ARGS[@]}" -t "${E2E_IMAGE}" --build-arg "FOLIO_SERVER_IMAGE=${SERVER_IMAGE}" -f "${REPO_ROOT}/e2e/Dockerfile" "${REPO_ROOT}"

dc() {
  local proj="$1"
  shift
  docker compose -p "${proj}" -f "${COMPOSE_FILE}" "$@"
}

json_field() {
  local json="$1"
  local field="$2"
  node -e "const o = JSON.parse(process.argv[1]); if (o[process.argv[2]] === undefined) process.exit(1); process.stdout.write(String(o[process.argv[2]]));" "${json}" "${field}"
}

issue_token() {
  local proj="$1"
  shift
  dc "${proj}" exec -T folio-server node dist/cli.js token issue "$@" --json
}

revoke_token() {
  local proj="$1"
  local token_id="$2"
  dc "${proj}" exec -T folio-server node dist/cli.js token revoke --id "${token_id}" --json >/dev/null
}

# Black-box check: scan raw SQLite files (.db / -wal) to assert zero plaintext token leakage.
assert_no_plaintext_tokens() {
  local proj="$1"
  shift
  dc "${proj}" exec -T folio-server node -e '
    const fs = require("node:fs");
    const tokens = process.argv.slice(1).filter(Boolean);
    const files = ["/data/folio.db", "/data/folio.db-wal", "/data/folio.db-shm"].filter(f => fs.existsSync(f));
    if (files.length === 0) {
      console.error("SECURITY CHECK FAILED: 0 SQLite DB files found under /data to scan for plaintext tokens");
      process.exit(1);
    }
    for (const f of files) {
      const buf = fs.readFileSync(f);
      for (const tok of tokens) {
        if (buf.includes(Buffer.from(tok, "utf8"))) {
          console.error(`SECURITY VIOLATION: plaintext token leaked in ${f}`);
          process.exit(1);
        }
      }
    }
    console.log(`[e2e] Plaintext token check passed across ${files.length} DB file(s) (${tokens.length} tokens checked).`);
  ' "$@"
}

run_core_http() {
  local proj="${PROJECT_BASE}-core"
  ACTIVE_PROJECTS+=("${proj}")
  echo ""
  echo "[e2e] === Phase A: Core + Multi-Tenant + Concurrency + Protocol + S3 Binary (HTTP, 01-06, 09-11) ==="
  dc "${proj}" --profile s3 up -d --wait rustfs
  FOLIO_S3_ENDPOINT="http://rustfs:9000" \
  FOLIO_S3_BUCKET="folio-e2e-blobs" \
  FOLIO_S3_ACCESS_KEY="folio_e2e_key" \
  FOLIO_S3_SECRET_KEY="folio_e2e_secret" \
  FOLIO_MAX_BINARY_BYTES="1048576" \
  dc "${proj}" --profile s3 up -d --wait folio-server

  local tok_a_write_json tok_a_read_json tok_a_actor2_json tok_b_write_json tok_exp_json tok_rev_json
  tok_a_write_json="$(issue_token "${proj}" --tenant tenant-a --actor user:alice --scope write --label e2e-a-write)"
  tok_a_read_json="$(issue_token "${proj}" --tenant tenant-a --actor agent:reader --scope read --label e2e-a-read)"
  tok_a_actor2_json="$(issue_token "${proj}" --tenant tenant-a --actor agent:reviewer --scope write --label e2e-a-actor2)"
  tok_b_write_json="$(issue_token "${proj}" --tenant tenant-b --actor user:bob --scope write --label e2e-b-write)"
  tok_exp_json="$(issue_token "${proj}" --tenant tenant-a --actor agent:ephemeral --scope write --ttl 1s --label e2e-expired)"
  tok_rev_json="$(issue_token "${proj}" --tenant tenant-a --actor agent:revoked --scope write --label e2e-revoked)"

  local tok_a_write tok_a_read tok_a_actor2 tok_b_write tok_exp tok_rev tok_rev_id
  tok_a_write="$(json_field "${tok_a_write_json}" token)"
  tok_a_read="$(json_field "${tok_a_read_json}" token)"
  tok_a_actor2="$(json_field "${tok_a_actor2_json}" token)"
  tok_b_write="$(json_field "${tok_b_write_json}" token)"
  tok_exp="$(json_field "${tok_exp_json}" token)"
  tok_rev="$(json_field "${tok_rev_json}" token)"
  tok_rev_id="$(json_field "${tok_rev_json}" id)"

  revoke_token "${proj}" "${tok_rev_id}"
  sleep 2 # ensure 1s TTL token has genuinely expired

  assert_no_plaintext_tokens "${proj}" "${tok_a_write}" "${tok_a_read}" "${tok_a_actor2}" "${tok_b_write}" "${tok_exp}" "${tok_rev}"

  local test_files=(
    tests/01-lifecycle-crud.e2e.ts
    tests/02-first-class-guardrails.e2e.ts
    tests/03-search-and-listing.e2e.ts
    tests/04-concurrency-cas.e2e.ts
    tests/05-multitenant-auth.e2e.ts
    tests/06-protocol-robustness.e2e.ts
    tests/09-stateful-pbt.e2e.ts
    tests/10-memory-kind.e2e.ts
    tests/11-virtual-paths-and-s3-binary.e2e.ts
  )
  if [[ -n "${E2E_ONLY_TESTS:-}" ]]; then
    read -r -a test_files <<< "${E2E_ONLY_TESTS}"
  fi

  local vitest_args=("${test_files[@]}")
  if [[ -n "${E2E_VITEST_JSON_OUT:-}" ]]; then
    vitest_args+=(--reporter=default --reporter=json --outputFile=/state/vitest-results.json)
  fi

  local vitest_rc=0
  FOLIO_TRANSPORT="http" \
  FOLIO_TOKEN_A_WRITE="${tok_a_write}" \
  FOLIO_TOKEN_A_READ="${tok_a_read}" \
  FOLIO_TOKEN_A_ACTOR2="${tok_a_actor2}" \
  FOLIO_TOKEN_B_WRITE="${tok_b_write}" \
  FOLIO_TOKEN_EXPIRED="${tok_exp}" \
  FOLIO_TOKEN_REVOKED="${tok_rev}" \
  dc "${proj}" --profile runner run --rm --no-deps e2e-runner \
    npx vitest run "${vitest_args[@]}" || vitest_rc=$?

  if [[ -n "${E2E_VITEST_JSON_OUT:-}" ]]; then
    mkdir -p "$(dirname "${E2E_VITEST_JSON_OUT}")"
    dc "${proj}" --profile runner run --rm --no-deps -T e2e-runner \
      node -e 'const fs=require("node:fs"); if (fs.existsSync("/state/vitest-results.json")) process.stdout.write(fs.readFileSync("/state/vitest-results.json","utf8"));' \
      > "${E2E_VITEST_JSON_OUT}" 2>/dev/null || true
  fi
  if [[ "${vitest_rc}" -eq 0 && -z "${E2E_ONLY_TESTS:-}" ]]; then
    echo "[e2e] Phase A.2: Verifying folio-cli gc-blobs safety gates (--offline strict bool, nonexistent DB guard, dry-run)..."
    if dc "${proj}" exec -T folio-server node dist/cli.js gc-blobs --older-than-hours 0 --json >/dev/null 2>&1; then
      echo "[e2e] SECURITY VIOLATION: gc-blobs allowed deletion without --offline!" >&2
      return 1
    fi
    if dc "${proj}" exec -T folio-server node dist/cli.js gc-blobs --offline false --older-than-hours 0 --json >/dev/null 2>&1; then
      echo "[e2e] SECURITY VIOLATION: gc-blobs accepted --offline false!" >&2
      return 1
    fi
    if dc "${proj}" exec -T folio-server node dist/cli.js gc-blobs --db /tmp/does-not-exist-gc.db --offline --older-than-hours 0 --json >/dev/null 2>&1; then
      echo "[e2e] SECURITY VIOLATION: gc-blobs ran against nonexistent SQLite path!" >&2
      return 1
    fi
    if dc "${proj}" exec -T folio-server node dist/cli.js gc-blobs --db=/data/folio.db --db /data/folio.db --offline --dry-run --json >/dev/null 2>&1; then
      echo "[e2e] SECURITY VIOLATION: gc-blobs accepted duplicate --db flags!" >&2
      return 1
    fi
    if dc "${proj}" exec -T folio-server node dist/cli.js gc-blobs --offline --dry-run --older-than-hours=0 --db >/dev/null 2>&1; then
      echo "[e2e] SECURITY VIOLATION: gc-blobs accepted value-less --db flag!" >&2
      return 1
    fi
    if dc "${proj}" exec -T folio-server node dist/cli.js gc-blobs --offline --dry-run --older-than-hours= --json >/dev/null 2>&1; then
      echo "[e2e] SECURITY VIOLATION: gc-blobs accepted empty --older-than-hours=!" >&2
      return 1
    fi
    if dc "${proj}" exec -T folio-server node dist/cli.js gc-blobs --offline --dry-run --s3-prefix=/ --json >/dev/null 2>&1; then
      echo "[e2e] SECURITY VIOLATION: gc-blobs accepted slash-only --s3-prefix=/!" >&2
      return 1
    fi
    if dc "${proj}" exec -T folio-server node dist/cli.js gc-blobs --offline --dry-run --s3-prefix=/// --json >/dev/null 2>&1; then
      echo "[e2e] SECURITY VIOLATION: gc-blobs accepted slash-only --s3-prefix=///!" >&2
      return 1
    fi
    local gc_json
    gc_json="$(dc "${proj}" exec -T folio-server node dist/cli.js gc-blobs --offline --dry-run=true --older-than-hours 0 --json)"
    if ! node -e 'const r = JSON.parse(process.argv[1]); if (!r.ok || r.dry_run !== true || r.deleted_objects !== 0 || !(r.referenced_keys > 0) || !(r.scanned_objects >= r.referenced_keys) || typeof r.skipped_unmanaged !== "number") process.exit(1);' "${gc_json}"; then
      echo "[e2e] gc-blobs dry-run=true check failed: ${gc_json}" >&2
      return 1
    fi
    echo "[e2e] gc-blobs verified: ${gc_json}"
  fi
  return "${vitest_rc}"
}

run_restart() {
  local proj="${PROJECT_BASE}-restart"
  ACTIVE_PROJECTS+=("${proj}")
  echo ""
  echo "[e2e] === Phase B: Real Container Restart Persistence (07, SQLite + RustFS) ==="
  dc "${proj}" --profile s3 up -d --wait rustfs
  FOLIO_S3_ENDPOINT="http://rustfs:9000" \
  FOLIO_S3_BUCKET="folio-e2e-restart" \
  FOLIO_S3_ACCESS_KEY="folio_e2e_key" \
  FOLIO_S3_SECRET_KEY="folio_e2e_secret" \
  dc "${proj}" --profile s3 up -d --wait folio-server

  local tok_a_write_json tok_rev_json tok_a_write tok_rev tok_rev_id
  tok_a_write_json="$(issue_token "${proj}" --tenant tenant-a --actor user:alice --scope write --label e2e-restart)"
  tok_rev_json="$(issue_token "${proj}" --tenant tenant-a --actor agent:revoked --scope write --label e2e-restart-revoked)"
  tok_a_write="$(json_field "${tok_a_write_json}" token)"
  tok_rev="$(json_field "${tok_rev_json}" token)"
  tok_rev_id="$(json_field "${tok_rev_json}" id)"
  revoke_token "${proj}" "${tok_rev_id}"

  echo "[e2e] Phase B.1: Preparing state before container restart..."
  FOLIO_TRANSPORT="http" \
  FOLIO_RESTART_PHASE="prepare" \
  FOLIO_TOKEN_A_WRITE="${tok_a_write}" \
  FOLIO_TOKEN_REVOKED="${tok_rev}" \
  dc "${proj}" --profile runner run --rm --no-deps e2e-runner \
    npx vitest run tests/07-restart-persistence.e2e.ts

  echo "[e2e] Phase B.2: Restarting folio-server and rustfs containers..."
  dc "${proj}" --profile s3 restart rustfs folio-server
  FOLIO_S3_ENDPOINT="http://rustfs:9000" \
  FOLIO_S3_BUCKET="folio-e2e-restart" \
  FOLIO_S3_ACCESS_KEY="folio_e2e_key" \
  FOLIO_S3_SECRET_KEY="folio_e2e_secret" \
  dc "${proj}" --profile s3 up -d --wait rustfs folio-server

  echo "[e2e] Phase B.3: Verifying persistence & ledger continuation after restart..."
  FOLIO_TRANSPORT="http" \
  FOLIO_RESTART_PHASE="verify" \
  FOLIO_TOKEN_A_WRITE="${tok_a_write}" \
  FOLIO_TOKEN_REVOKED="${tok_rev}" \
  dc "${proj}" --profile runner run --rm --no-deps e2e-runner \
    npx vitest run tests/07-restart-persistence.e2e.ts
}

run_migrate() {
  local proj="${PROJECT_BASE}-migrate"
  ACTIVE_PROJECTS+=("${proj}")
  echo ""
  echo "[e2e] === Phase C: Docstore -> Folio Full Migration E2E (08) ==="
  dc "${proj}" up -d --wait folio-server

  echo "[e2e] Phase C.1: Running migration dry-run..."
  dc "${proj}" exec -T folio-server node dist/cli.js migrate-docstore \
    --db /data/folio.db \
    --input /fixtures/docstore-export.sample.json \
    --dry-run --json > "${RUN_OUT}/migration-dry-run.json"

  echo "[e2e] Phase C.2: Running real migration (pass 1)..."
  local report_json
  report_json="$(dc "${proj}" exec -T folio-server node dist/cli.js migrate-docstore \
    --db /data/folio.db \
    --input /fixtures/docstore-export.sample.json \
    --json)"

  echo "[e2e] Phase C.3: Running migration again to verify idempotency (pass 2)..."
  local report_pass2_json
  report_pass2_json="$(dc "${proj}" exec -T folio-server node dist/cli.js migrate-docstore \
    --db /data/folio.db \
    --input /fixtures/docstore-export.sample.json \
    --json)"

  echo "[e2e] Phase C.4: Verifying streaming NDJSON migration parity (counts + SHA-256 content) in isolated temp DB..."
  dc "${proj}" exec -T folio-server node -e '
    const fs = require("node:fs");
    const cp = require("node:child_process");
    const crypto = require("node:crypto");
    const { DatabaseSync } = require("node:sqlite");
    const sha = (s) => crypto.createHash("sha256").update(s || "", "utf8").digest("hex");
    const fixture = JSON.parse(fs.readFileSync("/fixtures/docstore-export.sample.json", "utf8"));
    const lines = [
      ...fixture.folders.map((f) => JSON.stringify({ kind: "folder", ...f })),
      ...fixture.docs.map((d) => JSON.stringify({ kind: "doc", ...d })),
    ];
    fs.writeFileSync("/tmp/e2e-sample.ndjson", lines.join("\n") + "\n", "utf8");
    const r1 = JSON.parse(cp.execFileSync("node", ["dist/cli.js", "migrate-docstore", "--db", "/tmp/e2e-ndjson.db", "--input", "/tmp/e2e-sample.ndjson", "--json"], { encoding: "utf8" }));
    const r2 = JSON.parse(cp.execFileSync("node", ["dist/cli.js", "migrate-docstore", "--db", "/tmp/e2e-ndjson.db", "--input", "/tmp/e2e-sample.ndjson", "--json"], { encoding: "utf8" }));

    // Verify actual SQLite persisted content (covers + all docs SHA-256) before deleting temp DB
    const db = new DatabaseSync("/tmp/e2e-ndjson.db", { readOnly: true });
    let contentOk = true;
    for (const folder of fixture.folders) {
      const idx = db.prepare("SELECT body FROM files WHERE tenant = ? AND namespace = ? AND entry_id = ? AND filename = ? AND deleted_at IS NULL").get(folder.tenant, "case", folder.id, "index.md");
      if (!idx || sha(idx.body) !== sha(folder.body)) {
        console.error("NDJSON cover SHA-256 mismatch:", folder.id);
        contentOk = false;
      }
      const rows = db.prepare("SELECT filename, body FROM files WHERE tenant = ? AND namespace = ? AND entry_id = ? AND filename != ? AND deleted_at IS NULL").all(folder.tenant, "case", folder.id, "index.md");
      const byName = new Map(rows.map((r) => [r.filename, sha(r.body)]));
      const allHashes = new Set(byName.values());
      for (const doc of fixture.docs.filter((d) => d.tenant === folder.tenant && d.folder_id === folder.id)) {
        const expHash = sha(doc.body);
        const isCleanFlat = !doc.title.includes("/") && !doc.title.includes("\\") && doc.title !== "index.md";
        if (isCleanFlat) {
          if (byName.get(doc.title) !== expHash) {
            console.error("NDJSON per-filename SHA-256 mismatch:", folder.id, doc.title);
            contentOk = false;
          }
        } else {
          const mapped = r1.path_mappings.find((m) => m.case_id === folder.id && m.old_path === doc.title);
          if (!mapped || byName.get(mapped.new_filename) !== expHash || !allHashes.has(expHash)) {
            console.error("NDJSON mapped-filename SHA-256 mismatch:", folder.id, doc.title, mapped);
            contentOk = false;
          }
        }
      }
    }
    db.close();

    for (const p of ["/tmp/e2e-sample.ndjson", "/tmp/e2e-ndjson.db", "/tmp/e2e-ndjson.db-wal", "/tmp/e2e-ndjson.db-shm"]) {
      if (fs.existsSync(p)) fs.unlinkSync(p);
    }
    if (!contentOk || r1.cases_imported !== fixture.folders.length || r2.cases_imported !== 0) {
      console.error("NDJSON migration parity failed:", { contentOk, r1, r2 });
      process.exit(1);
    }
    if (!r1.path_mappings.some((m) => m.case_id === "wf-aa1001" && m.old_path === "index.md" && m.new_filename !== "index.md")) {
      console.error("NDJSON migration missed index.md collision mapping:", r1.path_mappings);
      process.exit(1);
    }
    console.log(`[e2e] Streaming NDJSON migration parity verified (${r1.cases_imported} cases, ${r1.files_imported} files, 100% SHA-256 match).`);
  '

  local tok_personal_json tok_company_json tok_personal tok_company
  tok_personal_json="$(issue_token "${proj}" --tenant personal --actor user:alice --scope write --label e2e-mig-personal)"
  tok_company_json="$(issue_token "${proj}" --tenant company-team --actor agent:team-lead --scope write --label e2e-mig-company)"
  tok_personal="$(json_field "${tok_personal_json}" token)"
  tok_company="$(json_field "${tok_company_json}" token)"

  # Persist migration reports into the shared e2e-state volume for the runner container to assert.
  dc "${proj}" --profile runner run --rm -T \
    -e REPORT_PASS1="${report_json}" \
    -e REPORT_PASS2="${report_pass2_json}" \
    e2e-runner node -e '
      const fs = require("node:fs");
      fs.writeFileSync("/state/migration-report.json", process.env.REPORT_PASS1);
      fs.writeFileSync("/state/migration-report-pass2.json", process.env.REPORT_PASS2);
    '

  FOLIO_TRANSPORT="http" \
  FOLIO_TOKEN_A_WRITE="${tok_personal}" \
  FOLIO_TOKEN_B_WRITE="${tok_company}" \
  dc "${proj}" --profile runner run --rm e2e-runner \
    npx vitest run tests/08-docstore-migration.e2e.ts
}

run_stdio() {
  local proj="${PROJECT_BASE}-stdio"
  ACTIVE_PROJECTS+=("${proj}")
  echo ""
  echo "[e2e] === Phase D: Local Single-User stdio Mode Equivalence (01-04, 06) ==="
  FOLIO_TRANSPORT="stdio" \
  dc "${proj}" --profile runner run --rm --no-deps e2e-runner \
    npx vitest run \
      tests/01-lifecycle-crud.e2e.ts \
      tests/02-first-class-guardrails.e2e.ts \
      tests/03-search-and-listing.e2e.ts \
      tests/04-concurrency-cas.e2e.ts \
      tests/06-protocol-robustness.e2e.ts \
      tests/09-stateful-pbt.e2e.ts \
      tests/10-memory-kind.e2e.ts
}

run_postgres() {
  local proj="${PROJECT_BASE}-pg16"
  ACTIVE_PROJECTS+=("${proj}")
  echo ""
  echo "[e2e] === Phase E: Stock PostgreSQL 16 + RustFS Full E2E + Restart + Legacy SQLite Migration ==="
  FOLIO_STORAGE="postgres" dc "${proj}" --profile postgres --profile s3 up -d --wait postgres rustfs
  FOLIO_STORAGE="postgres" \
  FOLIO_S3_ENDPOINT="http://rustfs:9000" \
  FOLIO_S3_BUCKET="folio-e2e-pg-blobs" \
  FOLIO_S3_ACCESS_KEY="folio_e2e_key" \
  FOLIO_S3_SECRET_KEY="folio_e2e_secret" \
  FOLIO_MAX_BINARY_BYTES="1048576" \
  dc "${proj}" --profile postgres --profile s3 up -d --wait folio-server

  local tok_a_write_json tok_a_read_json tok_a_actor2_json tok_b_write_json tok_exp_json tok_rev_json
  tok_a_write_json="$(issue_token "${proj}" --tenant tenant-a --actor user:alice --scope write --label e2e-pg-a-write)"
  tok_a_read_json="$(issue_token "${proj}" --tenant tenant-a --actor agent:reader --scope read --label e2e-pg-a-read)"
  tok_a_actor2_json="$(issue_token "${proj}" --tenant tenant-a --actor agent:reviewer --scope write --label e2e-pg-a-actor2)"
  tok_b_write_json="$(issue_token "${proj}" --tenant tenant-b --actor user:bob --scope write --label e2e-pg-b-write)"
  tok_exp_json="$(issue_token "${proj}" --tenant tenant-a --actor agent:ephemeral --scope write --ttl 1s --label e2e-pg-expired)"
  tok_rev_json="$(issue_token "${proj}" --tenant tenant-a --actor agent:revoked --scope write --label e2e-pg-revoked)"

  local tok_a_write tok_a_read tok_a_actor2 tok_b_write tok_exp tok_rev tok_rev_id
  tok_a_write="$(json_field "${tok_a_write_json}" token)"
  tok_a_read="$(json_field "${tok_a_read_json}" token)"
  tok_a_actor2="$(json_field "${tok_a_actor2_json}" token)"
  tok_b_write="$(json_field "${tok_b_write_json}" token)"
  tok_exp="$(json_field "${tok_exp_json}" token)"
  tok_rev="$(json_field "${tok_rev_json}" token)"
  tok_rev_id="$(json_field "${tok_rev_json}" id)"

  revoke_token "${proj}" "${tok_rev_id}"
  sleep 2

  FOLIO_STORAGE="postgres" \
  FOLIO_TRANSPORT="http" \
  FOLIO_TOKEN_A_WRITE="${tok_a_write}" \
  FOLIO_TOKEN_A_READ="${tok_a_read}" \
  FOLIO_TOKEN_A_ACTOR2="${tok_a_actor2}" \
  FOLIO_TOKEN_B_WRITE="${tok_b_write}" \
  FOLIO_TOKEN_EXPIRED="${tok_exp}" \
  FOLIO_TOKEN_REVOKED="${tok_rev}" \
  dc "${proj}" --profile postgres --profile runner run --rm --no-deps e2e-runner \
    npx vitest run \
      tests/01-lifecycle-crud.e2e.ts \
      tests/02-first-class-guardrails.e2e.ts \
      tests/03-search-and-listing.e2e.ts \
      tests/04-concurrency-cas.e2e.ts \
      tests/05-multitenant-auth.e2e.ts \
      tests/06-protocol-robustness.e2e.ts \
      tests/09-stateful-pbt.e2e.ts \
      tests/10-memory-kind.e2e.ts \
      tests/11-virtual-paths-and-s3-binary.e2e.ts

  echo "[e2e] Phase E.2: PG16 + RustFS real restart persistence (07)..."
  FOLIO_STORAGE="postgres" FOLIO_TRANSPORT="http" FOLIO_RESTART_PHASE="prepare" \
  FOLIO_TOKEN_A_WRITE="${tok_a_write}" FOLIO_TOKEN_REVOKED="${tok_rev}" \
  dc "${proj}" --profile postgres --profile runner run --rm --no-deps e2e-runner \
    npx vitest run tests/07-restart-persistence.e2e.ts

  FOLIO_STORAGE="postgres" dc "${proj}" --profile postgres --profile s3 restart postgres rustfs folio-server
  FOLIO_STORAGE="postgres" \
  FOLIO_S3_ENDPOINT="http://rustfs:9000" \
  FOLIO_S3_BUCKET="folio-e2e-pg-blobs" \
  FOLIO_S3_ACCESS_KEY="folio_e2e_key" \
  FOLIO_S3_SECRET_KEY="folio_e2e_secret" \
  FOLIO_MAX_BINARY_BYTES="1048576" \
  dc "${proj}" --profile postgres --profile s3 up -d --wait postgres rustfs folio-server

  FOLIO_STORAGE="postgres" FOLIO_TRANSPORT="http" FOLIO_RESTART_PHASE="verify" \
  FOLIO_TOKEN_A_WRITE="${tok_a_write}" FOLIO_TOKEN_REVOKED="${tok_rev}" \
  dc "${proj}" --profile postgres --profile runner run --rm --no-deps e2e-runner \
    npx vitest run tests/07-restart-persistence.e2e.ts

  echo "[e2e] Phase E.3: Legacy v0.1 SQLite -> PG16 migration (cases + memory + snapshots + fl_* token hash preservation)..."
  dc "${proj}" exec -T folio-server node -e '
    const { DatabaseSync } = require("node:sqlite");
    const crypto = require("node:crypto");
    const cp = require("node:child_process");
    const fs = require("node:fs");
    const dbPath = "/tmp/legacy-v1-source.db";
    if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
    const db = new DatabaseSync(dbPath);
    const rawFlToken = "fl_legacy01_0123456789abcdef0123456789abcdef0123456789abcdef";
    const tokHash = crypto.createHash("sha256").update(rawFlToken, "utf8").digest("hex");
    db.exec(`
      CREATE TABLE cases (tenant TEXT, id TEXT, kind TEXT, title TEXT, description TEXT, pinned INTEGER, archived INTEGER, tags_json TEXT, revision INTEGER, created_at TEXT, updated_at TEXT, created_by TEXT, updated_by TEXT, PRIMARY KEY(tenant, id));
      CREATE TABLE files (tenant TEXT, case_id TEXT, filename TEXT, body TEXT, revision INTEGER, lines INTEGER, bytes INTEGER, deleted INTEGER, next_entry_no INTEGER, created_at TEXT, updated_at TEXT, created_by TEXT, updated_by TEXT, PRIMARY KEY(tenant, case_id, filename));
      CREATE TABLE file_snapshots (tenant TEXT, case_id TEXT, filename TEXT, revision INTEGER, body TEXT, lines INTEGER, bytes INTEGER, created_at TEXT, updated_at TEXT, created_by TEXT, updated_by TEXT, PRIMARY KEY(tenant, case_id, filename, revision));
      CREATE TABLE tokens (id TEXT PRIMARY KEY, token_hash TEXT UNIQUE, tenant TEXT, actor TEXT, scope TEXT, label TEXT, created_at TEXT, expires_at TEXT, revoked_at TEXT);
    `);
    const now = "2026-10-01T00:00:00.000Z";
    db.prepare("INSERT INTO cases VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)").run("legacy-t", "c-mig001", "case", "Legacy Case", "", 0, 0, "[\"ops\"]", 2, now, now, "alice", "alice");
    db.prepare("INSERT INTO cases VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)").run("legacy-t", "m-mig001", "memory", "Legacy Fact", "Pinned fact", 1, 0, "[\"type:reference\"]", 1, now, now, "alice", "alice");
    db.prepare("INSERT INTO files VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)").run("legacy-t", "c-mig001", "index.md", "# Legacy v2", 2, 1, 11, 0, 1, now, now, "alice", "alice");
    db.prepare("INSERT INTO files VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)").run("legacy-t", "m-mig001", "index.md", "fact body", 1, 1, 9, 0, 1, now, now, "alice", "alice");
    db.prepare("INSERT INTO file_snapshots VALUES (?,?,?,?,?,?,?,?,?,?,?)").run("legacy-t", "c-mig001", "index.md", 1, "# Legacy v1", 1, 11, now, now, "alice", "alice");
    db.prepare("INSERT INTO file_snapshots VALUES (?,?,?,?,?,?,?,?,?,?,?)").run("legacy-t", "c-mig001", "index.md", 2, "# Legacy v2", 1, 11, now, now, "alice", "alice");
    db.prepare("INSERT INTO tokens VALUES (?,?,?,?,?,?,?,?,?)").run("tk_legacy01", tokHash, "legacy-t", "alice", "write", "preserved-fl", now, null, null);
    db.close();

    const dry = JSON.parse(cp.execFileSync("node", ["dist/cli.js", "migrate-legacy-sqlite", "--input", dbPath, "--dry-run", "--json"], { encoding: "utf8" }));
    const real = JSON.parse(cp.execFileSync("node", ["dist/cli.js", "migrate-legacy-sqlite", "--input", dbPath, "--json"], { encoding: "utf8" }));
    fs.unlinkSync(dbPath);
    if (!dry.dryRun || real.entriesImported !== 2 || real.tokensImported !== 1) {
      console.error("Legacy SQLite -> PG16 migration failed:", { dry, real });
      process.exit(1);
    }
    // Verify migrated fl_* token authenticates live against HTTP /v1/memory/index!
    fetch("http://127.0.0.1:8080/v1/memory/index", { headers: { Authorization: "Bearer " + rawFlToken } })
      .then(async (r) => {
        if (!r.ok) { console.error("Migrated fl_* token auth failed:", r.status); process.exit(1); }
        const j = await r.json();
        if (!j.hookSpecificOutput.additionalContext.includes("m-mig001")) {
          console.error("Migrated memory card missing from index:", j);
          process.exit(1);
        }
        console.log("[e2e] Legacy SQLite -> PG16 migration & fl_* token preservation verified.");
      })
      .catch((e) => { console.error(e); process.exit(1); });
  '

  echo "[e2e] Phase E.4: Materialize pre-template PG16 policies without rewriting user state..."
  dc "${proj}" exec -T folio-server node --input-type=module <<'JS'
    import { Client } from "pg";
    import { execFileSync } from "node:child_process";
    import assert from "node:assert/strict";
    const db = new Client({ connectionString: process.env.FOLIO_PG_URL });
    await db.connect();
    const read = async () => (await db.query(`SELECT * FROM entries WHERE tenant='legacy-t' ORDER BY id`)).rows;
    const before = await read();
    assert.equal(before.length, 2);
    assert.deepEqual(before.map(r => r.meta.template), ["work", "memory"]);
    await db.query(`UPDATE entries SET meta=meta-'file_rules'-'fixed_files'-'template' WHERE tenant='legacy-t'`);
    const run = flag => JSON.parse(execFileSync("node", ["dist/cli.js", "migrate-templates", flag], { encoding: "utf8" }));
    assert.equal(run("--dry-run").pending, 2);
    assert.equal(run("--offline").changed, 2);
    assert.equal(run("--offline").changed, 0);
    assert.deepEqual(await read(), before);
    await db.end();
JS

}

case "${MODE}" in
  all)
    run_core_http
    run_restart
    run_migrate
    run_stdio
    run_postgres
    ;;
  core)
    run_core_http
    ;;
  restart)
    run_restart
    ;;
  migrate)
    run_migrate
    ;;
  stdio)
    run_stdio
    ;;
  postgres)
    run_postgres
    ;;
  *)
    echo "Unknown mode: ${MODE}. Expected one of: all | core | restart | migrate | stdio | postgres" >&2
    exit 2
    ;;
esac

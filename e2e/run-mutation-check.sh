#!/usr/bin/env bash
set -euo pipefail

# Targeted Mutation Check for Folio Write-Gate & Multi-Tenant Invariants (spec/testing.md §4.3).
# Injects controlled single-point faults into a disposable copy of server/ and verifies
# that Tier 1 pure-Docker E2E catches and kills 100% of mutants (zero surviving mutants).

REPO_ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
TMP_BASE="$(mktemp -d /tmp/folio-mutation-XXXXXX)"
trap 'rm -rf "${TMP_BASE}"' EXIT

if [[ ! -f "${REPO_ROOT}/server/src/service.ts" ]]; then
  echo "[mutation] server/src/service.ts not found yet (stub baseline). Mutation check requires full server implementation." >&2
  exit 1
fi

# Define targeted mutants: <name>|<relative_file>|<search_regex>|<replace_expr>|<e2e_target_tests>
MUTANTS=(
  "inv1-bypass-cas|server/src/service.ts|expected_revision !== existing\\.revision|false|tests/01-lifecycle-crud.e2e.ts"
  "inv3-allow-ledger-overwrite|server/src/service.ts|APPEND_ONLY_FILES\\.has\\(filename\\)|false|tests/02-first-class-guardrails.e2e.ts"
  "inv3-allow-index-delete|server/src/service.ts|filename === \"index\\.md\"|false|tests/02-first-class-guardrails.e2e.ts"
  "inv3-shift-index-8kib-threshold|server/src/validation.ts|bytes > INDEX_WARN_BYTES|bytes >= INDEX_WARN_BYTES|tests/02-first-class-guardrails.e2e.ts"
  "inv4-clear-archive-on-write|server/src/store/sqlite.ts|SET updated_at = \\? WHERE tenant = \\? AND id = \\?|SET updated_at = ?, archived = 0 WHERE tenant = ? AND id = ?|tests/03-search-and-listing.e2e.ts"
  "auth-bypass-readonly-scope|server/src/mcp/server.ts|actor\\.scope !== \"write\"|false|tests/05-multitenant-auth.e2e.ts"
  "tenant-drop-fts-filter|server/src/store/sqlite.ts|AND f\\.tenant = \\?|AND (f.tenant = ? OR 1 = 1)|tests/05-multitenant-auth.e2e.ts"
)

KILLED=0
SURVIVED=0
UNAPPLIED=0

for spec in "${MUTANTS[@]}"; do
  IFS='|' read -r name rel_file search_re replace_str test_file <<< "${spec}"
  work="${TMP_BASE}/${name}"
  mkdir -p "${work}"
  cp -a "${REPO_ROOT}/server" "${work}/server"
  cp -a "${REPO_ROOT}/e2e" "${work}/e2e"

  target="${work}/${rel_file}"
  if [[ ! -f "${target}" ]]; then
    echo "[mutation] UNAPPLIED ${name}: missing ${rel_file}"
    UNAPPLIED=$((UNAPPLIED + 1))
    continue
  fi

  APPLIED="$(node -e '
    const fs = require("node:fs");
    const [file, pattern, repl] = process.argv.slice(1);
    const src = fs.readFileSync(file, "utf8");
    const re = new RegExp(pattern, "g");
    if (!re.test(src)) { process.stdout.write("0"); process.exit(0); }
    fs.writeFileSync(file, src.replace(re, repl), "utf8");
    process.stdout.write("1");
  ' "${target}" "${search_re}" "${replace_str}")"

  if [[ "${APPLIED}" != "1" ]]; then
    echo "[mutation] UNAPPLIED ${name}: pattern not matched in ${rel_file}"
    UNAPPLIED=$((UNAPPLIED + 1))
    continue
  fi

  echo "[mutation] Testing mutant '${name}' against ${test_file}..."
  if E2E_ONLY_TESTS="${test_file}" bash "${work}/e2e/run-e2e.sh" core >/dev/null 2>&1; then
    echo "[mutation] SURVIVED ❌ ${name} — E2E FAILED TO CATCH THIS MUTANT!"
    SURVIVED=$((SURVIVED + 1))
  else
    echo "[mutation] KILLED ✅ ${name}"
    KILLED=$((KILLED + 1))
  fi
done

echo ""
echo "[mutation] Summary: killed=${KILLED} survived=${SURVIVED} unapplied=${UNAPPLIED} total=${#MUTANTS[@]}"
if [[ "${SURVIVED}" -gt 0 || "${UNAPPLIED}" -gt 0 ]]; then
  exit 1
fi

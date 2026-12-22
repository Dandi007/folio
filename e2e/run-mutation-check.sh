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
  "inv1-bypass-cas|server/src/service.ts|expectedRevision: params\\.expected_revision|expectedRevision: resolved.entry.revision|tests/01-lifecycle-crud.e2e.ts"
  'inv3-allow-ledger-overwrite|server/src/service.ts|rule === "append_only"|false|tests/02-first-class-guardrails.e2e.ts'
  'inv3-allow-index-delete|server/src/service.ts|rule === "protected" && operation !== "text"|rule === "protected" && operation === "binary"|tests/02-first-class-guardrails.e2e.ts'
  "inv3-shift-index-8kib-threshold|server/src/validation.ts|bytes > INDEX_WARN_BYTES|bytes >= INDEX_WARN_BYTES|tests/02-first-class-guardrails.e2e.ts"
  "inv4-expose-archived-in-default-list|server/src/service.ts|includeArchived: Boolean\\(params\\.include_archived\\)|includeArchived: true|tests/03-search-and-listing.e2e.ts"
  "inv-memory-allow-extra-files|server/src/service.ts|resolved\\.kind === \"memory\" && filename !== INDEX_FILENAME|resolved.kind !== resolved.kind && filename !== INDEX_FILENAME|tests/10-memory-kind.e2e.ts"
  'inv-memory-allow-ledgers|server/src/service.ts|rule !== "append_only"|rule !== "append_only" && entry.namespace !== MEMORY_NAMESPACE|tests/10-memory-kind.e2e.ts'
  "auth-bypass-readonly-scope|server/src/mcp/server.ts|actor\\.scope !== \"write\"|actor.scope !== actor.scope|tests/05-multitenant-auth.e2e.ts"
  "auth-bypass-token-gate|server/src/http/server.ts|opts\\.authMode === \"token\"|opts.authMode !== opts.authMode|tests/05-multitenant-auth.e2e.ts"
  "tenant-drop-search-filter|server/src/service.ts|this\\.vellum\\.search\\(actor, \\{|this.vellum.search({ ...actor, tenant: \"tenant-a\" }, {|tests/05-multitenant-auth.e2e.ts"
)

# Step 0: Require unmutated baseline to build, start, and pass all targeted E2E suites first.
# This prevents infra/Docker failures from falsely killing mutants.
BASELINE_TESTS="tests/01-lifecycle-crud.e2e.ts tests/02-first-class-guardrails.e2e.ts tests/03-search-and-listing.e2e.ts tests/05-multitenant-auth.e2e.ts tests/10-memory-kind.e2e.ts"
BASELINE_JSON="${TMP_BASE}/baseline.vitest.json"
echo "[mutation] Running unmutated baseline verification first..."
if ! E2E_ONLY_TESTS="${BASELINE_TESTS}" E2E_VITEST_JSON_OUT="${BASELINE_JSON}" bash "${REPO_ROOT}/e2e/run-e2e.sh" core >/dev/null 2>&1; then
  echo "[mutation] BASELINE FAILED — refusing to run mutation check on broken baseline or Docker env." >&2
  exit 1
fi
node -e '
  const fs = require("node:fs");
  const r = JSON.parse(fs.readFileSync(process.argv[1], "utf8"));
  if (!r.success || !(r.numPassedTests > 0) || r.numFailedTests !== 0) {
    console.error("[mutation] Invalid baseline vitest report:", r);
    process.exit(1);
  }
  console.log(`[mutation] Baseline verified: ${r.numPassedTests}/${r.numTotalTests} tests passed.`);
' "${BASELINE_JSON}"

KILLED=0
SURVIVED=0
UNAPPLIED=0
INFRA_ERRORS=0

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

  MUTANT_JSON="${TMP_BASE}/${name}.vitest.json"
  echo "[mutation] Testing mutant '${name}' against ${test_file}..."
  if E2E_ONLY_TESTS="${test_file}" E2E_VITEST_JSON_OUT="${MUTANT_JSON}" bash "${work}/e2e/run-e2e.sh" core >/dev/null 2>&1; then
    echo "[mutation] SURVIVED ❌ ${name} — E2E FAILED TO CATCH THIS MUTANT!"
    SURVIVED=$((SURVIVED + 1))
  else
    # Verify structured Vitest report actually executed the targeted test file and failed on
    # genuine test assertion(s) (not docker build error, compose failure, timeout, or ECONNREFUSED).
    if [[ -s "${MUTANT_JSON}" ]] && node -e '
      const fs = require("node:fs");
      const [jsonPath, expectedFile] = process.argv.slice(1);
      const r = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
      if (!(r.numTotalTests > 0) || !(r.numFailedTests > 0)) process.exit(1);
      const targetSuite = (r.testResults || []).find((tr) => typeof tr.name === "string" && tr.name.endsWith(expectedFile));
      if (!targetSuite) process.exit(1);
      const failedAssertions = (targetSuite.assertionResults || []).filter((a) => a.status === "failed");
      if (failedAssertions.length === 0) process.exit(1);
      const hasRealAssertionFailure = failedAssertions.some((a) =>
        (a.failureMessages || []).some((m) =>
          /(AssertionError|\bexpected\b)/i.test(m) &&
          !/(SyntaxError|TypeError|ReferenceError|Unexpected|ECONNREFUSED|ETIMEDOUT|Test timed out|fetch failed)/i.test(m),
        ),
      );
      if (!hasRealAssertionFailure) process.exit(1);
      process.exit(0);
    ' "${MUTANT_JSON}" "${test_file}" 2>/dev/null; then
      echo "[mutation] KILLED ✅ ${name}"
      KILLED=$((KILLED + 1))
    else
      echo "[mutation] INFRA_ERROR ⚠️  ${name} — exited non-zero without structured Vitest assertion failure!"
      INFRA_ERRORS=$((INFRA_ERRORS + 1))
    fi
  fi
done

echo ""
echo "[mutation] Summary: killed=${KILLED} survived=${SURVIVED} unapplied=${UNAPPLIED} infra_errors=${INFRA_ERRORS} total=${#MUTANTS[@]}"
if [[ "${SURVIVED}" -gt 0 || "${UNAPPLIED}" -gt 0 || "${INFRA_ERRORS}" -gt 0 ]]; then
  exit 1
fi

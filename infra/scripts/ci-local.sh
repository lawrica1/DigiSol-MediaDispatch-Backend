#!/usr/bin/env bash
# Runs the CI pipeline (.github/workflows/ci.yml) on this machine and writes a log per step to ci-reports/.
# Needs: Node 26, pnpm 12, PostgreSQL 16 + TimescaleDB and Redis (pnpm infra:up), a Chromium for Playwright.
# RELEASE=1 adds the release checks: the browser matrix, the visual comparison of 132 screens and the security scans
# (infra/scripts/security-scans.sh; needs Docker, and Semgrep when SEMGREP_RULES_DIR is set).
set -uo pipefail
cd "$(dirname "$0")/../.."
export TEST_PG_ADMIN_URL="${TEST_PG_ADMIN_URL:-postgresql://postgres:devpass@localhost:5432/postgres}"
export E2E_PG_ADMIN_URL="${E2E_PG_ADMIN_URL:-$TEST_PG_ADMIN_URL}"
export NEXT_TELEMETRY_DISABLED=1
export TURBO_TELEMETRY_DISABLED=1 DO_NOT_TRACK=1
mkdir -p ci-reports
status=0
step() {
  local name="$1"; shift
  local t0=$(date +%s)
  if "$@" > "ci-reports/$name.log" 2>&1; then r=PASS; else r=FAIL; status=1; fi
  printf '%-22s %s  (%ss)\n' "$name" "$r" "$(( $(date +%s) - t0 ))" | tee -a ci-reports/summary.txt
}
: > ci-reports/summary.txt
step install          pnpm install --frozen-lockfile
step secrets-scan     bash -c 'if command -v gitleaks >/dev/null; then gitleaks dir . --no-banner; else grep -rInE "(sk_live_|sk_test_[A-Za-z0-9]{10,}|AKIA[0-9A-Z]{16}|-----BEGIN (RSA|EC|OPENSSH) PRIVATE KEY-----|xox[bp]-)" --exclude-dir=node_modules --exclude-dir=.next --exclude-dir=dist --exclude-dir=ci-reports --exclude-dir=target --exclude=".env" --exclude=ci-local.sh . && exit 1 || exit 0; fi'
step audit            pnpm audit --prod --audit-level high
step format           pnpm format:check
step build            pnpm build
step lint             pnpm lint
step typecheck        pnpm typecheck
step unit             pnpm test
step integration      pnpm test:integration
step openapi          bash -c 'cd apps/api && node dist/openapi/export.js /tmp/openapi.check.json && diff -q /tmp/openapi.check.json ../../docs/openapi/openapi.json'
step e2e              pnpm --filter @md/web test:e2e
if [ "${RELEASE:-0}" = 1 ]; then
  step e2e-matrix       pnpm --filter @md/web test:e2e:matrix
  step visual           pnpm --filter @md/web test:visual
  step security-scans   bash infra/scripts/security-scans.sh
fi
echo "Overall: $([ $status -eq 0 ] && echo PASS || echo FAIL)" | tee -a ci-reports/summary.txt
exit $status

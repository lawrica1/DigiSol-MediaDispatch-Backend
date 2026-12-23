#!/usr/bin/env bash
# Security scans for MediaDispatch. Run from the repository root. Reports go to $OUT (default ci-reports/security).
# Tools are pinned: Semgrep 1.189.0 (pip), gitleaks 8.30.1, Trivy 0.77.0 (images pinned by digest).
# Never use Trivy 0.69.4 (compromised release, CVE-2026-33634).
set -uo pipefail
OUT=${OUT:-ci-reports/security}
SEMGREP=${SEMGREP:-semgrep}
SEMGREP_RULES_DIR=${SEMGREP_RULES_DIR:-}   # path to a clone of github.com/semgrep/semgrep-rules (pinned commit)
GITLEAKS_IMAGE=zricethezav/gitleaks@sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f
TRIVY_IMAGE=aquasec/trivy@sha256:6c905f47039ccead7e05e9c452b9a880e02d5a410d7eb6b70fa71fd9f7f54a36
# Optional: a CA bundle for networks that intercept HTTPS (mounted into the Trivy container).
CA_BUNDLE=${CA_BUNDLE:-}
mkdir -p "$OUT"
OUT=$(cd "$OUT" && pwd)   # absolute, for the container mounts
fail=0

echo "== dependency audit"
pnpm audit --prod >"$OUT/pnpm-audit.txt" 2>&1 || { echo "pnpm audit found issues"; fail=1; }

echo "== secrets (gitleaks)"
docker run --rm -v "$PWD:/repo:ro" -v "$OUT:/out" "$GITLEAKS_IMAGE" dir /repo --config /repo/.gitleaks.toml \
  --redact --no-banner --report-format json --report-path /out/gitleaks.json >"$OUT/gitleaks.txt" 2>&1 || { echo "gitleaks found leaks"; fail=1; }

if [ -n "$SEMGREP_RULES_DIR" ]; then
  R=$(realpath "$SEMGREP_RULES_DIR")
  P=$(echo "${R#/}" | tr / .)   # semgrep names rules after their folder path
  echo "== code scan (semgrep)"
  # Excluded rules, reviewed 2026-12-13 (docs/verification/3.7/SCAN-TRIAGE.md):
  # - style only: i18n key format, JSX text, props spreading (translations are checked by tsc);
  # - html-in-template-string / raw-html-format: every HTML builder (emails, invoices, reports, certificates,
  #   overlays) escapes interpolated text with esc(); covered by unit tests;
  # - missing-template-string-indicator: matches "${" inside regex character classes; tsc catches real misses;
  # - no-replaceall: String.replaceAll is supported on Node 26 and every target browser;
  # - no-stringify-keys, react-props-in-state, useless-assignment: correctness hints, all reviewed sites are intended.
  "$SEMGREP" scan --metrics=off --disable-version-check --error \
    --config "$R/javascript" --config "$R/typescript" --config "$R/generic/secrets" \
    --exclude-rule "$P.typescript.react.portability.i18next.i18next-key-format" \
    --exclude-rule "$P.typescript.react.portability.i18next.jsx-not-internationalized" \
    --exclude-rule "$P.typescript.react.best-practice.react-props-spreading" \
    --exclude-rule "$P.javascript.lang.security.html-in-template-string" \
    --exclude-rule "$P.javascript.express.security.injection.raw-html-format" \
    --exclude-rule "$P.javascript.lang.correctness.missing-template-string-indicator" \
    --exclude-rule "$P.javascript.lang.correctness.no-replaceall" \
    --exclude-rule "$P.javascript.lang.correctness.no-stringify-keys" \
    --exclude-rule "$P.javascript.lang.correctness.useless-assignment" \
    --exclude-rule "$P.typescript.react.best-practice.react-props-in-state" \
    --json -o "$OUT/semgrep.json" apps packages >"$OUT/semgrep.txt" 2>&1 || { echo "semgrep found issues"; fail=1; }
fi

echo "== vulnerabilities and misconfiguration (trivy fs)"
TRIVY_ENV=()
if [ -n "$CA_BUNDLE" ]; then
  TRIVY_ENV=(-v "$CA_BUNDLE:/etc/ssl/certs/extra-ca.crt:ro" -e SSL_CERT_FILE=/etc/ssl/certs/extra-ca.crt
    -e HTTPS_PROXY="${HTTPS_PROXY:-}" -e HTTP_PROXY="${HTTP_PROXY:-}" -e NO_PROXY="${NO_PROXY:-}")
fi
mkdir -p "${TRIVY_CACHE:-$HOME/.cache/trivy}"
docker run --rm --network host "${TRIVY_ENV[@]}" -v "$PWD:/repo:ro" -v "$OUT:/out" \
  -v "${TRIVY_CACHE:-$HOME/.cache/trivy}:/root/.cache/trivy" "$TRIVY_IMAGE" fs --skip-version-check \
  --scanners vuln,misconfig --severity HIGH,CRITICAL --exit-code 1 \
  --skip-dirs node_modules --skip-dirs apps/desktop/src-tauri/target \
  --format table -o /out/trivy-fs.txt /repo || { echo "trivy found issues"; fail=1; }

# Images are scanned from the inside (`trivy rootfs /` run in the image itself), so a 4 GB worker image is never
# exported to disk. The Trivy binary is copied out of the pinned Trivy image; the vulnerability database is the one
# the source scan above just downloaded.
if [ -n "${IMAGES:-}" ]; then
  TB=$(mktemp -d)
  cid=$(docker create "$TRIVY_IMAGE")
  docker cp "$cid:/usr/local/bin/trivy" "$TB/trivy" >/dev/null && docker rm "$cid" >/dev/null
  for img in $IMAGES; do
    echo "== image $img"
    n=$(echo "$img" | tr '/:' '__')
    scan() {
      docker run --rm -u 0 --network none --entrypoint /trivy/trivy -v "$TB:/trivy:ro" -v "$OUT:/out" \
        -v "${TRIVY_CACHE:-$HOME/.cache/trivy}:/root/.cache/trivy" "$img" rootfs --skip-db-update \
        --skip-java-db-update --skip-version-check --cache-dir /root/.cache/trivy --skip-dirs /proc --skip-dirs /sys "$@" /
    }
    scan --scanners vuln --severity HIGH,CRITICAL --ignore-unfixed --exit-code 1 --format table \
      -o "/out/trivy-image-$n.txt" || { echo "$img has fixable HIGH/CRITICAL"; fail=1; }
    scan --scanners vuln --format cyclonedx -o "/out/sbom-$n.cdx.json" >/dev/null 2>&1 || true
  done
  rm -rf "$TB"
fi
exit $fail

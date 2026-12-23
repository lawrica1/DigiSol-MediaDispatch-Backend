# Sub-phase 3.7 research: full verification

Date: 12 December 2026 · Owner: Office of the CVO · Rule: research before build.

Scope (build plan): Playwright E2E across Chromium, Firefox, WebKit and a mobile viewport for every module and child tab; visual
regression of 132 screens (light and dark); axe with zero serious or critical issues; k6 load (500 users, 10,000 posts in one
minute); chaos (worker and Redis killed mid-publish); Semgrep, npm audit, Trivy, gitleaks, ZAP baseline; ASVS 5.0 level 2
checklist; deployment rehearsal on a clean Ubuntu 24.04 host from the DID; backup and restore drill; runbooks; as-built
SDD/DID/UM update; final Verification Report.

## Findings

| # | Topic | Finding (checked 12 Dec 2026) | Source |
|---|---|---|---|
| F1 | Browsers | Playwright **1.65.2** (in the lockfile) ships Chromium build 1255, Firefox **159.0** and WebKit **27.2**. Its download hosts are blocked on this build machine; the same browsers come from Microsoft's official image `mcr.microsoft.com/playwright:v1.65.2-noble` (digest `sha256:d25b33f3…d071d2e5`). | playwright.dev; build machine check |
| F2 | Load testing | **k6 2.4.0** (k6 2.x since 2026; scripts are ES modules, `k6/http`, scenarios with `constant-arrival-rate` for a fixed request rate). Official image `grafana/k6` (digest `sha256:3d8e5c7f…6e`). | grafana.com/docs/k6 release notes |
| F3 | Container and dependency scan | **Trivy 0.77.0**. Trivy 0.69.4 and the `trivy-action`/`setup-trivy` tags were compromised in March 2026 (CVE-2026-33634, GHSA-69fq-xp46-6x23); use a later release pinned by digest (`aquasec/trivy@sha256:6c905f47…7f54a36`), never a floating action tag. | NVD CVE-2026-33634; Tenable plugin 303932 |
| F4 | Secrets scan | **gitleaks 8.30.1** (`zricethezav/gitleaks`, digest `sha256:c00b6bd0…bb7f`). `gitleaks dir` scans a folder without git history (the code is not in a repository yet). | gitleaks README |
| F5 | Static analysis | **Semgrep 1.189.0** (PyPI). The Semgrep registry (`semgrep.dev`) is blocked here, so the open rules from the `semgrep/semgrep-rules` repository are used directly (JavaScript, TypeScript, generic secrets, Dockerfile, YAML). | pypi.org/project/semgrep; github.com/semgrep/semgrep-rules |
| F6 | Dynamic scan | **ZAP 2.17.0** baseline (passive scan after a spider). The `ghcr.io/zaproxy/zaproxy` image cannot be downloaded here, so the official Linux release (Java 21 present) runs the same baseline with the packaged scan rules. Baseline is passive only, safe against a running system. | zaproxy.org/docs/docker/baseline-scan; ZAP release notes |
| F7 | Standard | **OWASP ASVS 5.0.0** (May 2025): 17 chapters, levels 1 to 3; level 2 is the target. The checklist will map each L2 requirement to evidence (code, test, ADR) or mark it not applicable with a reason. | owasp.org/www-project-application-security-verification-standard |
| F8 | Visual regression | Playwright `toHaveScreenshot` with per-browser baselines; animations off, fixed clock and fonts, a small pixel tolerance. Baselines are approved at 3.7 and kept in the repository. | playwright.dev/docs/test-snapshots |
| F9 | Chaos | BullMQ jobs locked by a killed worker return as "stalled" after the lock time and are retried; publishing must stay idempotent (the 3.2 executor checks the platform before re-posting ambiguous ones). Redis loss: the API must answer with a plain error and recover when Redis returns, with no duplicate posts. | docs.bullmq.io (stalled jobs) |
| F10 | Next.js | Next 16.5.x security release is announced for 15 December 2026; 3.7 is tested on 16.5.1 and the upgrade is re-checked when it ships. | Phase 3 research |

## Decisions

1. Run the browser matrix locally with the official Playwright browsers (F1); mobile = Pixel 7 and iPhone 15 device profiles.
2. Load and chaos tests run against the sandbox platforms (no real posts) on this machine; results are scaled, and the target host size
   (Contabo VPS 30) is noted next to each number.
3. All scanner versions are pinned by digest in `infra/security/` and the CI workflow (F3).
4. The deployment rehearsal uses a fresh Ubuntu 24.04 container as the "clean host", following the DID steps; anything that needs
   real DNS, TLS or Cloudflare is listed as a step for the production day.

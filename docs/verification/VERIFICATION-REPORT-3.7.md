# Verification Report · Phase 3, sub-phase 3.7 Full verification

**Project:** DigiSol MediaDispatch · **Owner:** Office of the CVO · **Date:** 13 December 2026 · **Gate:** 3.7 (signed off by the CVO on 13 December 2026; version 1.0.0)
**Inputs:** Build plan v1.0 (gates 3.0 to 3.6 approved), design pack v1.0, SDD v1.0, DID v1.0 and the 3.7 research note
(`docs/research/PHASE-3.7-RESEARCH.md`).

## 1. Result

**Every check in the 3.7 row of the build plan passes.** The release pipeline (`RELEASE=1 infra/scripts/ci-local.sh` with
`TURBO_FORCE=true`, nothing from cache) runs the 11 normal CI steps plus the browser matrix, the visual check and the security
scans: **14 of 14 steps pass**. Logs: `docs/verification/3.7-ci-run/`.

| Check (build plan) | Target | Measured | Result |
|---|---|---|---|
| Unit, integration and browser tests | All pass | **813 tests, 0 failed** (table below) | Pass |
| Browser journeys on Chromium, Firefox, WebKit, Pixel 7, iPhone 15 | Every module and child tab, every browser | 65 journeys on each of the 5 browsers, all pass | Pass |
| Visual regression | 132 screens | 132 screens in light and dark = 264 reference images; no unexpected change | Pass |
| Accessibility (axe) | 0 serious or critical | 0 on all 132 screens in both themes, plus every step of the main journeys | Pass |
| Load (k6) | 500 users, p95 under 300 ms | p95 **83 ms**, p99 134 ms, 28,407 requests, 0 errors | Pass |
| Load (k6) | 10,000 posts due in one minute, 0 lost | **10,000 of 10,000 published**, last after 113 s, 0 lost | Pass |
| Failure test | Kill worker and Redis while publishing | 2,000 of 2,000 published, **0 lost, 0 duplicates** | Pass |
| Security scans | No high or critical | Semgrep 0, pnpm audit 0, gitleaks 0, Trivy code 0, Trivy images 0 fixable, ZAP 0 High | Pass |
| OWASP ASVS 5.0 Level 2 | Checklist | 253 requirements: 202 met, 41 not applicable, 7 partly met, 3 production steps (§6) | Done |
| Deployment rehearsal | Ubuntu 24.04 host from the DID | Stack up from the production files, **18 of 18 smoke checks** | Pass |
| Backup and restore drill | Point-in-time restore | Full backup in 3 to 5 s; restore to a chosen minute in **28 s**, data after that minute gone, data before kept | Pass |
| Runbooks | Written | R1 to R10 in `docs/runbooks/` | Done |
| As-built documents | SDD, DID, UM updated | Design pack v1.0 rebuilt as built and verified | Done |

| Suite | Tests | Result |
|---|---|---|
| Unit (all packages, desktop setup page) | 442 | pass |
| Unit: desktop shell in Rust (`cargo test`) | 5 | pass |
| Integration: database (RLS attacks, migrations, seed) | 24 | pass |
| Integration: API on real PostgreSQL 16 + TimescaleDB, Redis, S3 | 225 | pass |
| Integration: worker with real BullMQ | 35 | pass |
| Integration: `@md/media` and `@md/studio` | 17 | pass |
| Browser E2E (Chromium, with axe), fresh database | 65 | pass |
| **Total** | **813** | **0 failed** |

The database suite (24) runs as part of both the unit and the integration steps; it is counted once here. The Rust tests run with
`cargo test` in the desktop build. Every browser project ran with no retry needed.

On top of that total, the release steps ran the same browser journeys on Firefox, WebKit, Pixel 7 and iPhone 15 (65 each), and
the visual check (2 tests covering 264 screens, each also checked with axe).

Security scans in the final run: Semgrep 0 findings, pnpm audit 0, gitleaks 0, Trivy code 0. The four images were scanned when
they were built for rehearsal 3 (0 fixable HIGH or CRITICAL); the only product change since is one log line in the key rotation tool.

Evidence: `docs/verification/3.7/` holds `load.md`, `chaos.md`, `SCAN-TRIAGE.md`, the raw load, chaos, browser and scan output, the
deployment rehearsal logs and the restore drill results.

## 2. Definition of done for 3.7 (from the build plan)

| Item | Evidence | Status |
|---|---|---|
| Playwright E2E across Chromium, Firefox, WebKit and mobile for every module and child tab | `playwright.config.ts` projects `chromium`, `firefox`, `webkit`, `mobile-chrome`, `mobile-safari`; logs in `3.7/browsers/` and the CI run | Done |
| Visual regression of 132 screens | `apps/web/e2e/visual.spec.ts`, 264 reference images | Done |
| axe zero serious or critical | Visual check runs axe on every screen in both themes; journeys run it at every step | Done |
| k6 load: 500 users, 10,000 posts in one minute | `infra/load/`, `3.7/load.md` | Done |
| Chaos: kill worker and Redis mid-publish | `infra/load/chaos.sh`, `3.7/chaos.md` | Done |
| Semgrep, npm audit, Trivy, gitleaks, ZAP baseline | `infra/scripts/security-scans.sh`, `3.7/SCAN-TRIAGE.md`, `3.7/scans/` | Done |
| ASVS 5.0 L2 checklist | `docs/security/ASVS-5.0-L2-CHECKLIST.md` (+ `SECURITY-INVENTORIES.md`) | Done |
| Deployment rehearsal on Ubuntu 24.04 from the DID | `infra/prod/`, `rehearsal/rehearse.sh`, `3.7/deploy-rehearsal-3.log` | Done (same host, §7) |
| Backup and restore drill | pgBackRest, `3.7/restore-drill-2.json`, runbooks R4 and R5 | Done |
| Runbooks | `docs/runbooks/R1` to `R10` | Done |
| As-built SDD, DID, UM | `phase2/DSG-MEDIADISPATCH-DOCS-v1.0.html` | Done |
| Final Verification Report | This document | Done |

## 3. What this means for a non-technical reader

1. **It works in every common browser.** The same 65 journeys (sign-in, two-step sign-in, publishing, Creative Studio, campaigns,
   approvals, inbox, analytics, billing, admin and more) pass on Chrome, Firefox, Safari's engine, an Android phone and an iPhone.
2. **Screens stay as designed.** Every one of the 132 screens is compared with a reference picture in light and dark mode, so an
   accidental change to the look is caught before release. Every screen is also checked for accessibility.
3. **It holds up under load.** With 500 people using it at once and 10,000 posts due in the same minute, pages answered in under a
   tenth of a second for 95% of requests, and every post was published.
4. **It survives crashes.** Stopping the publishing worker and the queue server without warning lost no post and published none twice.
5. **It can be installed, backed up and restored by following the documents.** The production stack was started from the
   deployment files, checked, backed up, and restored to a chosen minute.

## 4. Problems found by these checks and fixed

| # | Found by | Problem | Severity | Fix | Proof |
|---|---|---|---|---|---|
| F1 | Load test | Services checked permissions again with the person's roles and ignored an API key's scopes, so keys were refused on Analytics, Campaigns, Calendar, Approvals, Inbox, Billing, Geo, AI and SEO | Medium (API keys partly unusable) | One rule everywhere: a key's scopes decide (`allowed()`) | API integration test |
| F2 | Load test | Analytics overview recomputed over all posts on every request (p95 752 ms under load) | Medium (speed) | Kept for 60 s per workspace and period; insights sync every 15 min anyway | Load run 3: p95 83 ms |
| F3 | ZAP | Signed-out visitors reached protected pages before being sent to sign-in; some forms could submit by GET | Low | Early redirect to sign-in; every form posts | ZAP re-run |
| F4 | Semgrep | AES-GCM did not pin the tag length; two patterns built from text; a de-duplication id looked like a secret key; a format string in the key rotation tool | Low | Fixed (`SCAN-TRIAGE.md`) | Semgrep 0, unit tests |
| F5 | Trivy (images) | The Debian base images carried fixable HIGH issues that could not be patched from here | Medium (supply chain) | Runtime images moved to Ubuntu 24.04 with the official Node.js 26.15.0 build checked by SHA-256 (ADR 0014) | Trivy 0 fixable in all 4 images |
| F6 | Phone browsers | Wide content made some screens wider than a phone | Low (layout) | Grid items may shrink; tables scroll in their own box | Overflow check on every screen |
| F7 | Firefox, WebKit | Clicks before the page was ready sometimes did a plain form post | Low (tests and slow phones) | The page marks when it is ready; tests wait for it | 5 browsers green |
| F8 | Rehearsal | The rehearsal script reused half-removed settings after a tear-down | Low (operations) | Script regenerates its own settings and never touches an operator's `.env.prod` | Rehearsal 3 |
| F9 | Release run | Test suites in different packages reset the shared database role password at the same time, so a suite could lose its connection | None (test only) | All suites use one password derived from the test server address | 14 of 14 steps |
| F10 | Release run | The saved API description still showed the old session cookie name (`md_at` instead of `__Host-md_at`) | Low (documentation) | Regenerated | OpenAPI drift step |
| F11 | Failure test | The duplicate check counted account-level events as duplicates | None (test only) | Query fixed; a second check compares platform post ids | Chaos run 2 |

## 5. Security review

The 3.7 scans and the ASVS 5.0 Level 2 review covered the whole code base, the four production images and the running stack.
Gaps fixed during the ASVS review (each with a test): `__Host-` and `__Secure-` cookie names over HTTPS; sessions end after 72 hours
idle and 30 days in all; removing a person's last membership ends their sessions; recovery codes stored as Argon2id hashes; refused
requests recorded as security events; SEO without a paid data source shows "not configured" instead of sample numbers. New
operations tools: master key rotation (`rotate-master-key`, runbook R7) and the audited two-person reset for a lost authenticator
(`reset-mfa`, runbook R8). `docs/security/SECURITY-INVENTORIES.md` lists the cryptography, data classes, outbound connections,
logging and remediation times.

Residual risk is listed in §6 and §7.

## 6. Decisions and deviations (Carl may change any of these)

- **Runtime base image:** Ubuntu 24.04 with the official Node.js build, instead of Debian (ADR 0014). The worker image uses the
  Playwright Ubuntu image because it needs Chromium.
- **Analytics overview may be up to 60 seconds old** (F2). Platform insights only refresh every 15 minutes.
- **ASVS items not fully met:** 7 partly met (for example, a breached-password check that lets sign-up continue if the checking
  service is down, and no one-click "sign this person out everywhere" for admins) and 3 set up on the production host (TLS settings
  at Cloudflare). Each is listed with its plan in the checklist.
- **Version 1.0.0:** set on every package, the desktop app, the API description and the documents after the CVO sign-off on 13 December 2026.

## 7. Limits of this verification (honest list)

1. **Rehearsal host:** the deployment rehearsal ran on this Ubuntu 24.04.5 build host as a separate stack, not on a fresh virtual
   machine (there was not enough disk for one). The first real deployment follows runbook R1 on the VPS.
2. **Sandbox platforms:** load and failure tests used the built-in sandbox platforms, so no real social network, payment or SMS
   provider was called. The sandbox cannot show a duplicate made on a platform's side after a crash; the retry rule for that is
   covered by recorded platform replies and runbook R6.
3. **One 4-CPU machine** ran the database, Redis, two API processes, one worker and the load generator together. Production has 8
   vCPUs and three workers, so the numbers are on the safe side.
4. **Visual references** were taken on Linux Chromium. Screens that show today's date may differ by a few pixels on another day;
   the check allows 1% of pixels to differ.
5. **Security keys and Cloudflare Access** were tested with Chromium's virtual authenticator and signed test tokens.
6. **Next.js 16.5.x security patch** is expected on 15 December 2026: upgrade and re-run the release pipeline when it ships
   (runbook R10).
7. **Carried over from 3.6:** macOS installer needs a Mac or GitHub; the Windows installer should be tried on a real PC.

## 8. What is needed from you before production

- **Decisions:** `ADMIN_ACCESS` (Cloudflare Access or IP allowlist); the records kept after an organisation is deleted (lawyer);
  audit-log retention period; desktop app server address.
- **Accounts and keys:** Campay and Fapshi (live), SMS provider, Anthropic API key, optional DataForSEO; Cloudflare Turnstile, Tunnel
  and Access; SMTP mail provider; Cloudflare R2 buckets for media and backups; C2PA signing certificate; desktop code-signing and
  update keys.
- **Legal:** Law 2024/017 authorisation and lawyer review; seller NIU and RCCM for invoices; XAF plan prices.

## 9. Next

Signed off on 13 December 2026. Version 1.0.0 is set everywhere and the source, installers and design pack are re-issued as the
first production version. The 11 CI steps were run again on the 1.0.0 code on 18 December 2026 and all pass (813 tests
including 65 browser journeys; logs in `docs/verification/1.0.0-ci-run/`), and the desktop installers were rebuilt as 1.0.0.
Production deployment follows runbook R1 once the accounts and decisions in §8 are ready.

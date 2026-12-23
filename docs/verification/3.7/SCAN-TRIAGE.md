# Security scan triage (sub-phase 3.7)

Scans run with `infra/scripts/security-scans.sh` on 13 December 2026. Reports are in `docs/verification/3.7/scans/`.

| Scan                                 | Tool and version                                                        | Result                                                                                                            |
| ------------------------------------ | ----------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------- |
| Dependency audit (production)        | pnpm audit (pnpm 12.28)                                                 | No known vulnerabilities, after 3 overrides in `pnpm-workspace.yaml` (effect, css-what, glob)                     |
| Secrets                              | gitleaks 8.30.1 (`.gitleaks.toml`)                                      | No leaks. Allowlisted: build output, `.env` files that never leave the machine, and 3 reviewed fake test fixtures |
| Code (SAST)                          | Semgrep 1.189.0, community rules for JavaScript, TypeScript and secrets | 0 open findings (see below)                                                                                       |
| Vulnerabilities and misconfiguration | Trivy 0.77.0 `fs`                                                       | 0 HIGH or CRITICAL in `pnpm-lock.yaml`, `Cargo.lock`, `infra/prod/Dockerfile`                                     |
| Container images                     | Trivy 0.77.0, scanning inside each image (`rootfs`)                     | 0 fixable HIGH or CRITICAL in migrate, api, web and worker after the base image change (see below)                |
| Running application                  | OWASP ZAP 2.17.0 baseline against the rehearsal stack                   | 0 High; 2 findings fixed, the rest triaged below (`scans/zap-baseline-before-fixes.md`, `scans/zap-baseline.md`)  |

## Semgrep: findings fixed

| Rule                      | Where                                 | Fix                                                                                                                                                      |
| ------------------------- | ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------- |
| gcm-no-tag-length         | `packages/core/src/crypto.ts`         | AES-256-GCM now sets `authTagLength: 16` on both cipher and decipher, and refuses any tag that is not 16 bytes, so a shortened tag can never be accepted |
| detect-non-literal-regexp | `packages/seo/src/social.ts`          | The SEO keyword was placed in a pattern without escaping. It is now escaped, and a unit test proves that `c++` or `c.+` are matched as plain text        |
| detect-non-literal-regexp | `packages/studio/src/exports.ts`      | Replaced the pattern with plain string handling                                                                                                          |
| hardcoded-hmac-key        | `packages/connectors/src/webhooks.ts` | The value was a de-duplication id, not a signature. It is now a plain SHA-256 hash, so it no longer looks like a secret key                              |
| useless-ternary           | `apps/web/.../engage/campaigns.tsx`   | Simplified                                                                                                                                               |
| (manual)                  | `apps/worker/src/engage.ts`           | The report download link in emails now goes through the same HTML escaping as every other value                                                          |

## Semgrep: reviewed and marked in code

Each site has a `nosemgrep -- reviewed:` comment that states why it is safe.

| Rule                      | Where                                                          | Why it is safe                                                                                          |
| ------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| detect-non-literal-regexp | `ai-gateway/capabilities.ts`, `ai-gateway/sandbox.ts`          | The tag is a fixed internal name                                                                        |
| detect-non-literal-regexp | `ai-gateway/safety.ts`, `preflight/engine.ts`, `seo/social.ts` | Banned words and keywords are escaped before use                                                        |
| detect-redos              | `media/policy.ts`                                              | The SVG check runs only on the first 8 KB of an upload                                                  |
| unsafe-dynamic-method     | `api/openapi/route.ts`                                         | The method comes from a typed list (get, post, put, patch, delete)                                      |
| insecure-innerhtml        | `creative-library/frame.ts`                                    | Runs inside the headless renderer; the overlay SVG holds only numbers, palette colours and escaped text |
| jquery-insecure-selector  | `seo/crawl.ts`                                                 | Fixed meta names and parsed elements, not selector strings from users                                   |

## Semgrep: rules excluded, with reasons

- Style only: `i18next-key-format` (2,527 hits), `jsx-not-internationalized`, `react-props-spreading`. Translations are typed and checked by the compiler.
- `html-in-template-string`, `raw-html-format`: every HTML builder (emails, invoices, reports, deletion certificates, overlays) escapes interpolated text with `esc()`. Each site was read on 13 December 2026.
- `missing-template-string-indicator`: matches `${` inside regex character classes. The compiler catches real misses.
- `no-replaceall`: `String.replaceAll` is supported by Node 26 and every target browser.
- `no-stringify-keys`, `react-props-in-state`, `useless-assignment`: correctness hints; every site is intended.

Generated code (Prisma client, the creative library's generated renderer), tests, end-to-end specs and test fixtures are listed in `.semgrepignore`.

## Container images

The first image scan, on the Debian 13 slim base with Node 26.14.0, found fixable HIGH and CRITICAL issues in Debian's
glibc, OpenSSL and zstd packages and 22 in the copy of `tar` bundled inside npm. The Debian mirrors could not be
reached from the build host, so the fix was to move the runtime to Ubuntu 24.04 with the official Node 26.15.0 tarball
(the December 2026 Node security release) and to remove npm from the runtime images. ADR 0014 records the decision.

| Image                     | Size    | Fixable HIGH or CRITICAL after the change |
| ------------------------- | ------- | ----------------------------------------- |
| migrate                   | 1.05 GB | 0                                         |
| api                       | 920 MB  | 0                                         |
| web                       | 520 MB  | 0                                         |
| worker (Chromium, ffmpeg) | 4.57 GB | 0                                         |

Unfixed issues (no patched package published yet) are listed in the reports and are rechecked monthly (runbook R10).

## ZAP baseline

| Finding                                                                                        | Risk                           | Outcome                                                                                                                                                                                            |
| ---------------------------------------------------------------------------------------------- | ------------------------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Big redirect: a signed-out request to an app page answered with a full page before redirecting | Low                            | Fixed: `proxy.ts` now sends a plain 307 to the sign-in page with a safe return path before any page is rendered                                                                                    |
| Sign-in form sent by GET with the password in the address when JavaScript had not loaded       | Informational, treated as real | Fixed: all 89 forms in the web app declare `method="post"`                                                                                                                                         |
| CSP `style-src 'unsafe-inline'`                                                                | Medium                         | Accepted: Next.js and React set inline style attributes for layout (charts, the doodle editor, progress bars); scripts stay nonce-only with `strict-dynamic`, which is what stops script injection |
| CSP header missing on 404 answers for `/_next/static/*` and `robots.txt`                       | Medium                         | Accepted: these are static files served outside the page middleware, carry no script and no user data                                                                                              |
| `md_locale` cookie without HttpOnly                                                            | Low                            | By design: it only holds the language (`en` or `fr`) and is read by the page; session cookies are HttpOnly with `__Host-` names                                                                    |
| `returnTo` value shown in a link                                                               | Informational                  | False positive: the value is checked by `safeReturnTo` (same-site paths only) and escaped by React                                                                                                 |

After the fixes (final images, `scans/zap-baseline.md`): 0 High; the big redirect and the password-in-address findings
are gone. One new Medium appeared because forms now post: **Absence of Anti-CSRF Tokens** on the sign-in forms (low
confidence). False positive for this design: the forms are sent by JavaScript to the API, which refuses any unsafe
request whose Origin (or Referer) is not the app's own address (`originCheck`) and, once signed in, also needs the
`x-csrf-token` header that matches the CSRF cookie. A form posted without JavaScript reaches only the web page, which
changes nothing.

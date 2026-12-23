# Security inventories

**Status:** v1.0, sub-phase 3.7 (as built). **Owner:** Office of the CVO. **Review:** at every release and at least every six months.
These lists back the ASVS 5.0 Level 2 checklist (`ASVS-5.0-L2-CHECKLIST.md`). Change them in the same change as the code they describe.

## 1. Cryptographic keys and their lifecycle (ASVS V11.1.1, V11.1.2)

| Key or secret | Algorithm and size | Where it lives | Used for | Rotation |
|---|---|---|---|---|
| `MASTER_KEY` | AES-256 (32 random bytes) | `.env.prod` (mode 600, root) and the offline password manager | Wraps each tenant's data key (AES-256-GCM, context `tenant:<id>`) | Yearly or on suspicion: set the new key with the old one as `MASTER_KEY_PREVIOUS`, run `rotate-master-key` (re-seals data keys, authenticator seeds and platform credentials), then drop the old key (runbook R7). |
| Tenant data keys | AES-256-GCM, 96-bit random IV, versioned envelope (`packages/core/src/crypto.ts`) | `tenant_keys`, wrapped | Platform tokens, TOTP seeds, platform credentials | New key per tenant; re-encrypt on tenant request or master rotation. |
| `JWT_SECRET` | HMAC-SHA-256, 256+ bits | `.env.prod` | Access tokens (`at+jwt`, 10 min), CSRF tokens | Rotate with a release: every session must sign in again. |
| Refresh, magic-link, reset, invitation, review-link tokens | 256-bit random, stored as SHA-256 | Database (hash only) | Bearer tokens | Single use or rotated on every use; lifetimes in SDD v1.0. |
| Recovery codes | About 50 bits each, argon2id | Database (hash only) | MFA recovery | Replaced when MFA is set up again. |
| Passwords | argon2id (`ARGON2_OPTIONS`) | Database (hash only) | Sign-in | By the person; no forced rotation. |
| API keys (`mdk_`) and personal tokens (`mdp_`) | 256-bit secret, SHA-256 at rest, shown once | Database (hash only) | API access | Expire or revoke in Security > API keys. |
| Webhook signing secrets | 256-bit, Standard Webhooks HMAC-SHA-256 | Database, encrypted | Signing outgoing webhooks | Rotate per endpoint in Settings > Webhooks. |
| `C2PA_KEY_PEM` | ECDSA P-256 (ES256) | `.env.prod` | Content Credentials on AI media | With the certificate (yearly). |
| `BACKUP_CIPHER_PASS` | pgBackRest AES-256-CBC repository encryption | `.env.prod` and offline copy | Every backup file | Never lose it; changing it needs a new backup repository. |
| TLS certificates | Cloudflare edge (or Let's Encrypt through Caddy) | Cloudflare / Caddy volume | HTTPS | Automatic. |
| Provider secrets (Meta, Google, Campay, Fapshi, Stripe, Twilio, Africa's Talking, Anthropic, DataForSEO, Turnstile, SMTP, R2) | Provider-defined | `.env.prod` | Calls to each provider | At least yearly and when staff with access leave. |

## 2. Communications (ASVS V13.1.1)

**Inbound:** browsers and the desktop app over HTTPS to Cloudflare, then the tunnel (`cloudflared`) to Caddy on the server. Caddy sends `/api/*` to the API replicas and the rest to the web replicas. Platform webhooks (Meta, WhatsApp, Telegram, payments, SMS delivery) arrive the same way and are verified by signature or shared token. No other port is open: the database, Redis, ClamAV, Loki and Grafana are on the private Docker network or bound to 127.0.0.1.

**Internal (one host, private Docker network, no TLS):** web -> API (`API_INTERNAL_URL`), API and workers -> PostgreSQL (roles `md_app`, `md_system`), Redis (password), ClamAV (clamd INSTREAM), Loki <- Alloy (log files).

**Outbound (TLS, certificates verified):**

| Purpose | Hosts |
|---|---|
| Social platforms | graph.facebook.com, rupload.facebook.com, graph.threads.net, api.x.com, api.linkedin.com, open.tiktokapis.com, api.pinterest.com, pinterest-media-upload.s3.amazonaws.com, www.googleapis.com (YouTube), youtubeanalytics.googleapis.com, mybusiness*.googleapis.com, api.telegram.org |
| Sign-in with Google or Microsoft | accounts.google.com, oauth2.googleapis.com, login.microsoftonline.com |
| Payments | www.campay.net, live.fapshi.com, api.stripe.com |
| SMS | api.africastalking.com, api.twilio.com |
| AI | api.anthropic.com |
| SEO data | api.dataforseo.com; site audits reach the public sites people enter, through the public-address guard |
| Security services | api.pwnedpasswords.com (k-anonymity), challenges.cloudflare.com (Turnstile) |
| Storage, mail, backups | Cloudflare R2 (media bucket, backup bucket), the SMTP relay |
| Customer webhooks | Public addresses people register, through the public-address guard, no redirects |

## 3. Data classes and how each is protected (ASVS V14.1.1, V14.1.2)

| Class | Examples | Protection |
|---|---|---|
| Secret | Platform tokens, TOTP seeds, provider credentials, signing keys | Encrypted with the tenant key (AES-256-GCM); never returned by the API; never logged (logger redaction). |
| Authentication | Passwords, recovery codes, session and API tokens | Stored only as argon2id or SHA-256 hashes; HTTPS only; `__Host-` cookies. |
| Personal | Names, emails, phone numbers, IP addresses in sign-in history, inbox messages | Tenant row-level security; export and deletion on request (Security > Data export & deletion, with certificate). Sign-in history is part of the audit log (see below). |
| Customer content | Posts, media, templates, reports | Tenant row-level security; media in a private bucket with signed links; virus-scanned on upload; trash purged after `TRASH_DAYS`. |
| Financial | Invoices, payments, credit records | Append-only events; kept for the legal period (list awaiting lawyer review); never deleted by tenant deletion. |
| Audit | Audit log, threat events, post events | Append-only (no update or delete grant for the app roles). Kept without automatic purge in this version; a retention period is to be set with the lawyer's review of the retained-records list. |
| Public | Published posts, plan names | No special protection. |

## 4. Logging (ASVS V16.1.1)

| Layer | What is logged | Where | Kept |
|---|---|---|---|
| Edge (Caddy) | Every request: time, method, path, status, duration, client IP (JSON) | stdout -> Loki | 30 days |
| API | Request id, user id, tenant id, route, status, duration; errors with stack (server only); secrets redacted | stdout -> Loki | 30 days |
| Worker | Job id, queue, tenant id, attempt, outcome; platform error codes | stdout -> Loki | 30 days |
| Security events | Sign-in success and failure, MFA, recovery code use, lockouts, refresh-token reuse, sign-out, refused permissions, CSRF and rate-limit refusals, admin and impersonation actions | `audit_log` table (append-only), visible in Security > Login activity, Audit log, Bot & threat events | No automatic purge yet (see data classes) |
| Database | Slow statements over 500 ms, errors | stdout -> Loki | 30 days |
| Backups | pgBackRest results | stdout -> Loki; `pgbackrest info` | 30 days |

Time is UTC everywhere (ISO 8601); the host keeps time with systemd-timesyncd. Loki and Grafana are reached only on the server (127.0.0.1) through an SSH tunnel.

## 5. Third-party components (ASVS V15.1.1, V15.1.2)

- **Inventory:** CycloneDX SBOMs for the source tree and each production image are produced by Trivy at every release (`docs/verification/3.7/`).
- **Remediation time frames** after a fix is available: critical 7 days, high 30 days, medium 90 days, low at the next planned upgrade. A critical issue with no fix gets a documented mitigation within 7 days.
- **Checks:** `pnpm audit`, Trivy (source and images) and gitleaks run in CI on every change and before every release; base images are pinned by digest and updated on purpose.

## 6. Resource-heavy functions (ASVS V15.1.3)

| Function | Where it runs | Limits |
|---|---|---|
| Template rendering, PDF reports (headless Chromium) | Worker, render queue | `RENDER_CONCURRENCY`; per person 60 studio jobs an hour; page timeout |
| Video and voice (FFmpeg) | Worker, media and render queues | `MEDIA_CONCURRENCY`; length and size caps per plan |
| Uploads (virus scan, sniffing, normalising) | Worker, media queue | 300 uploads an hour per person; size limit per kind; edge body limit 600 MB |
| Site audits (crawler) | Worker, growth queue | 200 pages per audit, timeouts; public addresses only |
| AI generation | API and worker | AI credits per tenant; provider timeouts |
| Publishing | Worker, publish queue | `PUBLISH_CONCURRENCY` (8 per worker); platform rate rules |
| Reports and exports | Worker | Queued jobs with worker concurrency; data exports run in the admin queue one at a time per worker |

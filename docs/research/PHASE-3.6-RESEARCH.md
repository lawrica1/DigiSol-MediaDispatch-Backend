# Sub-phase 3.6 research: admin and desktop

Date: 12 December 2026 · Owner: Office of the CVO · Rule: research before build.

Scope (build plan): Team & Access (5 tabs, built in 3.1), Security & Audit (5 tabs incl. Law 2024/017 export and deletion),
Settings (6 tabs, signed outbound webhooks, developer API keys), Super Admin (6 tabs, feature flags, read-only audited
impersonation), Tauri 2 desktop shell (Linux build here; Windows and macOS build scripts), plus the downloadable zip of desktop
installers the CVO asked for. Tests named in the plan: permission matrix for every role × action; deletion certificate test.

## Findings

| # | Topic | Finding (checked 12 Dec 2026) | Source |
|---|---|---|---|
| F1 | Tauri | Tauri CLI **2.13.0** (28 Nov 2026): new pacman target, Debian compression option, `bundle.windows.nsis.installerTarget`, uses an installed NSIS from `NSIS_PATH`/`PATH`; MSRV Rust 1.92. Bundler 2.11. | v2.tauri.app release notes |
| F2 | Windows from Linux | Officially: NSIS only (no MSI, WiX runs only on Windows), `x86_64-pc-windows-msvc` with `cargo-xwin`, which downloads the Windows SDK from Microsoft. Described as a last resort; CI on Windows preferred. WebView2 modes: downloadBootstrapper (default, 0 MB), embedBootstrapper (~1.8 MB), offlineInstaller (~127 MB), fixedRuntime (~180 MB). Cross-compiled installers must be signed with an external tool. | v2.tauri.app/distribute/windows-installer |
| F3 | This build machine | Microsoft download hosts (`aka.ms`, `download.visualstudio.microsoft.com`) are blocked here, so `cargo-xwin` cannot fetch the SDK. Ubuntu's mingw-w64 and NSIS are available, so a `x86_64-pc-windows-gnu` NSIS build can be attempted (unofficial target). macOS bundles need a Mac (Apple SDK and notarisation). | Build machine check |
| F4 | Signed webhooks | **Standard Webhooks**: headers `webhook-id`, `webhook-timestamp` (Unix seconds), `webhook-signature` (space-separated, `v1,<base64>`); HMAC-SHA256 over `id.timestamp.body` with the base64-decoded `whsec_` secret (24 to 64 random bytes); several signatures allowed for key rotation; send the exact bytes signed; receivers check the timestamp tolerance and use `webhook-id` for idempotency. Retries spanning days with backoff and jitter (example: now, 5 s, 5 min, 30 min, 2 h, 5 h, 10 h, 14 h, 20 h, 24 h), then disable and notify. Outbound calls must not reach internal addresses (SSRF). | github.com/standard-webhooks spec; OWASP Webhook Security cheat sheet |
| F5 | Cloudflare Access | Validate the `Cf-Access-Jwt-Assertion` header (not only the cookie): RS256, key by `kid` from `https://<team>.cloudflareaccess.com/cdn-cgi/access/certs` (keys rotate about every 6 weeks, never hard-code), `iss` = team domain, `aud` contains the application AUD tag, `exp`/`nbf`. `jose` recommended for Node. | developers.cloudflare.com Access "Validate JWTs" |
| F6 | Law 2024/017 | Regulator: Personal Data Protection Authority (independent). Breaches: inform the Authority and the person "immediately" (72 hours was only in the draft). Cross-border transfer needs prior authorisation. No mandatory DPO in the final text. The implementing decree is not yet adopted, so response deadlines for access and erasure are not fixed by decree; the design pack's 30-day completion with a certificate is kept as our rule. **VERIFY with counsel.** | DLA Piper Data Protection guide (Cameroon); LexAfrica Oct 2025 |
| F7 | Hardware keys for staff | WebAuthn (already in 3.1) can require a roaming authenticator and user verification; the console checks that the current session was verified with a security key recently, not only a password or TOTP. | 3.1 ADR 0004; W3C WebAuthn L3 |
| F8 | Access tokens | Practice for API tokens: a recognisable prefix (helps secret scanners), at least 128 bits of randomness, only a hash stored, shown once, scopes, expiry, last-used time, revocable. | GitHub token format notes; OWASP API Security Top 10 (API2) |

## Decisions for 3.6

| # | Decision |
|---|---|
| D1 | Security & Audit: Login Activity and Bot & Threat Events read the append-only audit log (sign-ins, failures, second-factor failures, refresh-token reuse, rate-limit and bot-check refusals, bad webhook signatures). Nothing new is stored about people beyond what the audit log already keeps. |
| D2 | Organisation API keys (Security › API Keys) and personal access tokens (Settings › Developer API) share one table: prefix `mdk_` (organisation) or `mdp_` (personal), 32 random bytes, SHA-256 stored, shown once, scopes limited to the creator's own permissions, optional expiry, last used, revoke. The API accepts them as `Authorization: Bearer`. |
| D3 | Outbound webhooks follow Standard Webhooks v1 (F4), are sent by the worker through the same private-address guard as the SEO crawler, retried on the published schedule, disabled after 24 hours of failure with a notification, and every attempt is logged (status, time, no response body beyond 1 KB). |
| D4 | Data export and deletion: requests for a person (team member or contact) or the whole organisation; export builds a zip of JSON files and hands out a 7-day link; deletion erases or anonymises personal data, keeps the audit log (legal record) with the person's identifiers replaced, and issues a certificate (PDF + SHA-256 of its contents) within 30 days. Organisation deletion needs the owner and a 7-day cooling-off period. |
| D5 | Super Admin access needs a recent security-key sign-in (F7) **and** either a valid Cloudflare Access token (F5) or an address in `ADMIN_ALLOWED_CIDRS`. Production refuses `ADMIN_ACCESS=off`. |
| D6 | Impersonation: read-only, 30 minutes at most, a reason is required, start and end are audited in the platform and the tenant's audit log; every request other than reading is refused while it lasts, and a banner shows it. |
| D7 | Plans & Pricing lets DigiSol staff set XAF (and USD) prices for plans and credit packs, so the open price decision can be entered without a release; changes are audited and never alter past invoices. |
| D8 | Platform App Credentials are stored sealed with the master key, shown only by their last four characters, and read by the connectors before environment values; every change is audited. |
| D9 | Desktop: Tauri 2 shell that opens the hosted web app (no second copy of the UI), single instance, tray, native notifications, deep links `mediadispatch://`, links to other sites open in the browser, signed updates. Linux `.deb` and `.AppImage` built here; Windows NSIS attempted with mingw (F3) and otherwise built by the included CI workflow on Windows; macOS by the CI workflow on a Mac runner. Installers ship unsigned until DigiSol's code-signing certificates exist (stated in the zip's README). |

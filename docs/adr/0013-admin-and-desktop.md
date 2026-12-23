# ADR 0013 · Admin and desktop: keys, webhooks, data requests, the Super Admin console and the desktop app

**Status:** accepted (sub-phase 3.6) · **Date:** 12 December 2026 · **Owner:** Office of the CVO

## Context

Sub-phase 3.6 adds Security & Audit, Settings and the Super Admin console (Team & Access was built in 3.1), and the
downloadable desktop installers the CVO asked for. The Phase 3 research set the rules: ASVS 5.0 level 2, Standard
Webhooks for outgoing events, Cameroon Law 2024/017 (and GDPR for EU contacts) for export and deletion, Cloudflare in
front of production, and Tauri 2 for the desktop shell.

## Decision

- **API keys and personal tokens.** Organisation keys (`mdk_…`) and personal tokens (`mdp_…`) are random 32-byte secrets
  shown once; only a SHA-256 hash and the last four characters are stored. Each has scopes and an optional expiry. A key or token can never manage keys, tokens or data requests: those routes require a person's
  session, and the check runs before the request body is read.
- **Outgoing webhooks follow Standard Webhooks.** Each delivery is signed (`webhook-id`, `webhook-timestamp`,
  `webhook-signature`, HMAC-SHA256 with a per-endpoint `whsec_` secret), retried on the standard schedule (10 attempts,
  from 5 s up to 24 h apart), and the endpoint is switched off after the last failure (shown in Settings › Webhooks).
  Endpoints must be `https`, and the sender refuses private network addresses and does not follow redirects. The delivery log keeps status and timing, never the secret.
- **Data export and deletion.** Exports are a zip of JSON files per table without key material, kept 7 days behind a
  presigned link. Deleting a person or contact erases or anonymises their personal data; work they made for the
  organisation stays without their name. Deleting a whole organisation waits 7 days (cancellable), then removes every
  row and file it owns except the records listed in `RETAINED` (audit and staff-access trail, accounting ledgers,
  publishing delivery trail, the request itself), each named on a PDF certificate whose SHA-256 is written to the audit
  log. The platform owner organisation (DigiSol Group) cannot be deleted or suspended.
- **Super Admin console needs two things:** a session signed in with a hardware security key (WebAuthn, recorded in the
  session as `hk`) and a trusted network (`ADMIN_ACCESS=cloudflare` checks the Cloudflare Access JWT, `cidr` checks an
  allowlist). Production refuses to start with `ADMIN_ACCESS=off`.
- **Impersonation is read-only and short.** A Super Admin gives a reason and up to 30 minutes; the new session refuses
  every write, shows a banner to the staff member, is recorded in `impersonations` and the organisation's audit log, and
  ends with sign-out.
- **Feature flags** are global with a percentage rollout and per-organisation overrides; the desktop download card in
  Settings is behind `desktop.app_download`.
- **API and worker start before the database is reachable** and load platform credentials when it is (every 15 s until
  then), so a slow database at boot does not take the service down.
- **Desktop app is a thin shell.** Tauri 2 opens the organisation's server in one window with a tray icon, single
  instance, remembered window state and `mediadispatch://open/<path>` links. Only the configured server's origin loads
  inside the window; other links open in the system browser; server pages get no access to the computer (IPC only for
  the bundled setup page). The server address is asked on first start or set at build time (`MEDIADISPATCH_SERVER`).
  Linux (.deb, AppImage) and Windows (NSIS, per-user, EN/FR) are built locally; macOS is built by the `desktop`
  workflow on a Mac runner.

## Not done on purpose

- **No automatic updates** in the desktop app yet: they need an update signing key pair and a hosted update file.
- **No desktop notifications bridge**: notifications stay in the web app (bell, email, digests) until a need is shown.
- **Installers are unsigned**: code signing needs DigiSol's Windows certificate and Apple Developer ID.

## Consequences

- Owners can connect other systems safely (keys, signed webhooks) without sharing passwords.
- The retained-records list needs the lawyer's review together with the Law 2024/017 authorisation.
- People who install the unsigned desktop app see a SmartScreen or Gatekeeper warning until signing is set up.

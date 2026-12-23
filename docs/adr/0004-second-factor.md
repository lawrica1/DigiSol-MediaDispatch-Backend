# ADR 0004: Second factor: TOTP for admins, security keys for Super Admin
Status: Accepted (3.1)

**Decision.** RFC 6238 TOTP (SHA-1, 6 digits, 30 s, ±1 step) with an atomic replay guard (`users.totp_last_counter`) and 10 single-use recovery codes. Mandatory for Super Admin, Tenant Owner and Workspace Admin: until set up, the session can only reach the setup endpoints. WebAuthn security keys (passkeys) are a second factor for everyone and required for the Super Admin console (JWT claim `hk`, enforced in 3.6). Lockout after 5 failures for 15 minutes; Cloudflare Turnstile after 3.
**Why not SMS OTP.** SIM-swap risk and cost; SMS stays for notifications (3.5).

# ADR 0003: Short access tokens, rotating refresh cookies, double-submit CSRF
Status: Accepted (3.1)

**Decision.** HS256 access token (10 min) in an httpOnly cookie; opaque refresh token (30 days) in an httpOnly cookie scoped to `/api/auth`, rotated on every use with family reuse detection (reuse revokes the family). Logout, password reset and reuse set `revoked_at`, checked on every request, so revocation is immediate. CSRF: readable `md_csrf` = HMAC of the session family, echoed in `X-CSRF-Token`, plus an Origin check on unsafe methods. Desktop (Tauri) sends `X-Client: desktop` and keeps tokens in the OS keychain.
**Consequences.** Stolen access tokens expire quickly; stolen refresh tokens are detected on reuse. The web app calls the API same-origin (`/api/*`), so cookies stay first-party and `SameSite=Lax` holds.

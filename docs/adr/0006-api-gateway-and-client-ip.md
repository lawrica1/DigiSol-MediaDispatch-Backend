# ADR 0006: Same-origin API gateway and client IP
Status: Accepted (3.1)

**Context.** Rate limits and lockouts key on the client IP. Next.js keeps an incoming `X-Forwarded-For` unchanged, so a header sent by a client could choose its own IP.
**Decision.** In production the edge (Cloudflare Tunnel ingress / Caddy) routes `/api/*` straight to the API, which trusts exactly the configured number of proxy hops (`TRUST_PROXY`). The web app also has a runtime gateway (`src/app/api/[...path]/route.ts`) for development, tests and single-host installs; it strips every client-supplied forwarding header and only passes an IP from a header named in `GATEWAY_CLIENT_IP_HEADER` (set by a trusted edge, e.g. `cf-connecting-ip`).
**Consequences.** IP spoofing through the gateway is not possible (unit-tested). Without an edge header, all gateway traffic shares one IP, so production must use the edge route (DID).

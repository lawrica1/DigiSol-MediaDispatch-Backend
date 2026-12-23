# ADR 0008 · Live publishing status over Server-Sent Events

**Status:** accepted (sub-phase 3.2) · **Date:** 9 December 2026 · **Owner:** Office of the CVO

## Context

The build plan named Socket.IO for live status. In 3.2 the only live need is one-way: the worker tells open screens that a post or a
channel changed (Queued → Publishing → Published, health changes). Browsers reach the API through the same-origin gateway (and, in
production, the edge), which already passes cookies, CSRF and the workspace header.

## Decision

- The worker and API publish small notices on Redis pub/sub, channel `md:events:{tenantId}`: `{type, workspaceId, id, status}`.
  Notices carry ids and statuses only, never post text, tokens or personal data.
- `GET /api/events?workspace=<id>` is an authenticated Server-Sent Events stream. It runs the same `authenticate`, second-factor,
  tenant-scope and `post:view` checks as every other route, and forwards only the notices of the requested workspace.
- The page re-fetches what changed through the normal RLS-checked API (debounced 250 ms) and refreshes every 30 s as a fallback.
- Heartbeat every 25 s; the browser reconnects after 5 s (`retry:`).

## Why not Socket.IO now

SSE is plain HTTP: it passes the Next gateway, Cloudflare and Caddy without upgrade handling, uses the existing cookie session and
CSRF-free GET semantics, and needs no extra server or sticky sessions. Two-way messaging (Unified Inbox typing, live comments) arrives
in 3.4; Socket.IO is reconsidered there if it is needed.

## Consequences

One Redis subscriber connection per open stream. At the Release-1 scale (hundreds of concurrent users) this is fine; 3.7 load tests
measure it, and a shared subscriber with in-process fan-out is the planned optimisation if needed.

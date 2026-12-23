# ADR 0001: One TypeScript monorepo with pnpm and Turborepo
Status: Accepted (gate 3.0, 2026-12-08)

**Context.** Web, API, workers, desktop shell and shared rules (RBAC, preflight, connectors) must agree on types and change together.
**Decision.** pnpm 12 workspaces + Turborepo; `apps/*` (web, api, worker, desktop) and `packages/*` (core, db, config, connectors, preflight, payments, ai-gateway, creative-library). Node 26 LTS, TypeScript 6.0 strict. pnpm `allowBuilds` lists exactly which packages may run install scripts.
**Consequences.** One lockfile and one CI; shared code is imported, not copied. Install scripts are deny-by-default (supply-chain control).

# DigiSol MediaDispatch · Phase 3 Research Dossier (Build)

**Document:** DSG-MD-P3-RD · **Version:** 1.0 · **Date:** 8 Dec 2026 · **Owner:** Office of the CVO · **Status:** approved by the CVO (gate 3.0, 8 Dec 2026)

This dossier is scoped to what the build needs that the Phase 2 dossier (`research/Phase2-Research-Dossier.md`, checked 8 Dec 2026) did not settle: the exact versions of the build stack, the two mobile-money aggregators Carl chose (Campay and Fapshi), the Stripe and LinkedIn API versions, and the security standard to evidence. Platform API limits, quotas, app-review paths, pricing and legal findings from Phase 2 still stand and are not repeated; they become encoded constants in `packages/connectors/*/limits.ts`, each with its source URL and check date.

## 1. Findings

| # | Finding | Source | Checked | Confidence |
|---|---|---|---|---|
| F1 | **Node.js 26 is the Active LTS** (to 27 Oct 2027, security to 30 Apr 2029). Node 24 and Node 22 are Maintenance LTS; Node 22 security support ends **30 Apr 2027**, four months after launch. | [endoflife.date/node](https://endoflife.date/node), [nodejs.org dist index](https://nodejs.org/dist/index.json) (v26.14.0 "Lithium") | 2026-12-08 | High |
| F2 | **Next.js 16.5** is current (released 2 Dec 2026; npm `next@16.5.1`). Supports React 19, Node ≥ 20.9. | [nextjs.org/blog/next-16-5](https://nextjs.org/blog/next-16-5), npm registry | 2026-12-08 | High |
| F3 | **Next.js security release on 15 Dec 2026**: 8 high, 1 medium, 1 low severity fixes, shipped only on the 16.5.x line. | [nextjs.org security notice](https://nextjs.org/blog/upcoming-nextjs-security-release-december-2026) | 2026-12-08 | High |
| F4 | **Express 5.3.0** is current on npm (Express 5 is the default line since March 2025). | npm registry; [expressjs.com v5.1 notice](https://expressjs.com/2025/03/31/v5-1-latest-release) | 2026-12-08 | High |
| F5 | **Prisma ORM 7.10.1** is the latest stable; Prisma 8 is still a release candidate (`8.0.0-rc.42`) although npm's `latest` tag points at it. | npm dist-tags; [Prisma changelog](https://www.prisma.io/changelog) | 2026-12-08 | High |
| F6 | **TypeScript 7.0** (native compiler) is out, but **typescript-eslint 8.75 supports TypeScript < 6.1 only**. TypeScript 6.0.3 is the newest version the lint toolchain supports. | npm registry (`typescript-eslint` peerDependencies) | 2026-12-08 | High |
| F7 | Other current majors: React 19.3, Tailwind CSS 4.3, Zod 4.6, BullMQ 6.7, Vitest 5.1, Playwright 1.65, Turborepo 2.11, pnpm 12, Socket.IO 4.8, Pino 10, Helmet 8, Stripe Node SDK 23.3, Konva 10 / react-konva 19, next-intl 4.17, TanStack Query 5, Zustand 5, zod-to-openapi 9, Testcontainers 12, MSW 3, Tauri CLI 2.13. | npm registry | 2026-12-08 | High |
| F8 | **Campay** (MTN MoMo + Orange Money, Cameroon). Hosts: `https://demo.campay.net` (demo, max 100 XAF per test transaction) and `https://www.campay.net`. Auth: `POST /api/token/` with `username`/`password` returns a token sent as `Authorization: Token <token>`. Push payment: `POST /api/collect/` (`amount` integer, `currency` XAF, `from` 2376XXXXXXXX, `description`, `external_reference`) returns `reference`, `ussd_code`, `operator`; status `GET /api/transaction/{reference}/` returns PENDING / SUCCESSFUL / FAILED. Refunds: `POST /api/withdraw/` (must be enabled per app). Hosted link: `POST /api/get_payment_link/`. Callback: query parameters `status, reference, amount, currency, operator, code, operator_reference, external_reference, signature`; **`signature` is a JWT signed with the app's webhook key** and must be verified. Demo test numbers: 237677777777 (MTN success), 237677777770 (MTN fail), 237699999999 (Orange success), 237699999990 (Orange fail). Error codes ER101 phone, ER102 carrier, ER201 amount (no decimals), ER301 balance. | [CamPay Postman docs](https://documenter.getpostman.com/view/2391374/T1LV8PVA); [campay-go-sdk](https://github.com/NdoleStudio/campay-go-sdk) (client.go, callback.go, environment.go); [CamPay Python SDK](https://github.com/CamPay/campay-python-sdk) | 2026-12-08 | Medium-high (official Postman page only partly readable; endpoint paths confirmed from two SDKs) |
| F9 | **Fapshi** (MTN MoMo + Orange Money, Cameroon). Hosts `https://sandbox.fapshi.com`, `https://live.fapshi.com`; headers `apiuser` + `apikey`. `POST /initiate-pay` (hosted link, expires 24 h), `POST /direct-pay` (push prompt, **disabled by default on live**; must be requested), `GET /payment-status/{transId}` (**max 6 requests/min per transId**), `POST /expire-pay`, `GET /transaction/{userId}`, `GET /search`, `POST /payout` (100–500,000 XAF). Minimum 100 XAF. Statuses CREATED, PENDING, SUCCESSFUL, FAILED, EXPIRED. Webhook fires once on SUCCESSFUL/FAILED/EXPIRED, **not retried**; verification is a static `x-wh-secret` header, not an HMAC. **No idempotency keys and `externalId` is not unique**: a retried create can duplicate a charge. | [docs.fapshi.com](https://docs.fapshi.com/llms-full.txt) | 2026-12-08 | High |
| F10 | **Stripe API version `2026-08-26.dahlia`** is the newest GA version (Dahlia release line began 2026-03-25 with breaking changes; later Dahlia versions are additive). | [Stripe changelog: Dahlia](https://docs.stripe.com/changelog/dahlia) | 2026-12-08 | High |
| F11 | **LinkedIn `Linkedin-Version: 202605`** is the newest Marketing/Community Management version; each version lives at least one year; a missing or sunset header returns an error. | [LinkedIn versioning](https://learn.microsoft.com/en-us/linkedin/marketing/versioning) | 2026-12-08 | High |
| F12 | **OWASP ASVS 5.0** (May 2025) is the current standard; "L2" now refers to ASVS 5.0 Level 2 with re-numbered chapters (V1 Encoding & Sanitization … V17 WebRTC). | [OWASP ASVS](https://github.com/OWASP/ASVS); [SoftwareMill summary](https://softwaremill.com/whats-new-in-asvs-5-0/) | 2026-12-08 | High |
| F13 | PostgreSQL 16 has no built-in `uuidv7()` (added in PostgreSQL 18). | PostgreSQL release notes | 2026-12-08 | High |
| F14 | Phase 2 findings still current today: Meta Graph **v26** (v21 removed 21 Jan 2027), Instagram publishing cap, TikTok per-post user choices and private-only until audit, YouTube 100 uploads/day per project, X $0.015 per post / $0.20 with URL, WhatsApp template-only outside 24 h, Reddit/Snapchat dropped, Pinterest Trial-access visibility, Twilio $0.317/segment to Cameroon. | `research/Phase2-Research-Dossier.md` | 2026-12-08 | As recorded there |

## 2. Implications for the build

1. **Runtime: Node 26 LTS** in Docker images and CI, with Node 24 also tested. The earlier "Node 22 LTS" choice would leave production on an unsupported runtime from May 2027 (F1).
2. **Web: Next.js 16.5.x**, upgraded to the 15 Dec security patch as soon as it ships; the build plan holds a slot for it and the CI dependency audit fails on any open high advisory (F2, F3).
3. **Language: TypeScript 6.0 (strict)** across the monorepo, so ESLint type-aware rules work. Re-evaluate TypeScript 7 when typescript-eslint supports it (F6).
4. **ORM: Prisma 7.10 (stable)**, not the Prisma 8 RC (F5). UUIDv7 ids are generated in the application layer; tenant isolation uses PostgreSQL Row-Level Security with a per-transaction `app.tenant_id` setting and a non-owner, `NOBYPASSRLS` application role (F13).
5. **Payments: one Payment Service, three adapters.**
   - **Campay** is the default push-to-pay rail for MTN MoMo and Orange Money, because it verifies callbacks with a signed JWT and offers withdrawals for refunds (F8).
   - **Fapshi** is the second rail and the hosted-link fallback. Because it has no idempotency and no webhook retry, the adapter (a) looks up `GET /transaction/{userId}` by our `externalId` before any retry of a timed-out create, (b) treats the webhook only as a hint and confirms with `GET /payment-status`, throttled under 6/min per transaction, and (c) relies on the reconciliation job for missed webhooks (F9).
   - **Stripe** (`2026-08-26.dahlia`, pinned) for cards through the DigiSol foreign entity; the entity's country remains open, so Stripe ships behind a feature flag (F10).
   - Automatic failover between Campay and Fapshi applies only when a create call fails **before** reaching the provider; otherwise the user is asked, so nobody is charged twice.
6. **LinkedIn connector** pins `Linkedin-Version: 202605` in one constant with a CI check that warns 60 days before its sunset (F11).
7. **Security evidence** is mapped to **ASVS 5.0 Level 2** requirement IDs in `docs/security/ASVS-L2.md` (F12).

## 3. Decisions changed by this research

| Earlier spec said | Build will use | Why |
|---|---|---|
| Node.js 22 LTS | Node.js 26 LTS (Node 24 tested too) | Node 22 security support ends 30 Apr 2027 (F1) |
| Next.js 15+ | Next.js 16.5.x, patched 15 Dec | Current line; security fixes only ship on 16.5.x (F2, F3) |
| MTN MoMo Open API and Orange Money Web Payment direct | Campay (default) + Fapshi (fallback) aggregators; direct operator APIs stay as a later adapter | Carl's decision (8 Dec); aggregators cover both operators with one KYC (F8, F9) |
| OWASP ASVS L2 | OWASP ASVS **5.0** L2 | Current version (F12) |
| TypeScript strict | TypeScript **6.0** strict | Lint toolchain does not yet support 7.0 (F6) |

## 4. Open risks and questions for Carl

| # | Item | Effect on the build | Proposed handling |
|---|---|---|---|
| R1 | No real credentials yet for any social platform, Campay, Fapshi, Stripe, Twilio, Google Maps or AI providers | Connectors and payment adapters are proven against recorded fixtures and the public sandboxes only; the live "sandbox smoke" suite runs once keys exist | Build and test fully against fixtures; ship a `pnpm smoke:<provider>` command for each provider that Carl's team runs with real keys |
| R2 | Platform app reviews (Meta, TikTok, LinkedIn, Pinterest, YouTube audit) are on DigiSol's side and take weeks | Until approved, live publishing is limited (private-only TikTok/YouTube, Pinterest Trial) | The app shows these limits as labelled capability flags; screencast-ready OAuth flows are part of 3.2 |
| R3 | No Contabo VPS or Cloudflare zone available to this build | The "deploy a fresh VPS from the DID" acceptance can only be rehearsed on a clean Ubuntu 24.04 container here | Rehearsal evidence in 3.7; the first real deploy is a short joint session when the VPS exists |
| R4 | Fapshi live `direct-pay` and `payout` are disabled until requested | Push prompts via Fapshi in production need DigiSol to ask Fapshi to enable them | Hosted link works without it; flagged in the DID |
| R5 | Campay webhook documentation is only partly public | Callback parsing is confirmed from two SDKs, not the full official page | Adapter confirms every callback through `GET /api/transaction/{reference}/` before crediting |
| R6 | The "non-technical tester completes wizard → publish on 3 platforms" acceptance needs a person | Cannot be done by the build agent | Scripted test session and checklist delivered in 3.7 for a DigiSol staff member |
| R7 | GitHub not connected (Carl chose project files only) | CI runs locally with the same workflow file; no GHCR images | The workflow is ready to run unchanged once a repository exists |

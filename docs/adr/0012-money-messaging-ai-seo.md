# ADR 0012 · Money, messaging, AI and SEO: payments, credits, SMS, the AI gateway and the crawler

**Status:** accepted (sub-phase 3.5) · **Date:** 12 December 2026 · **Owner:** Office of the CVO

## Context

Sub-phase 3.5 adds Billing & Subscriptions, Audience & Geo, the AI Hub and SEO & Discoverability. The Phase 2 dossier and the
Phase 3 research set the rails: Stripe does not serve Cameroon businesses (cards go through Stripe on a DigiSol foreign entity),
mobile money goes through local aggregators (Campay first, Fapshi as fallback), Fapshi has no idempotency key and does not retry
webhooks, Cameroon Law 2024/017 requires recorded consent for marketing messages, and XAF plan prices are not yet decided.
Carl waived the separate research step for 3.5; the existing dossiers were used.

## Decision

- **One payment state machine for every provider.** `initiated → pending → succeeded | failed | expired`, and `succeeded →
  refunded`. Every change is a row in `payment_events` with its source (`create`, `status`, `callback:<provider>`, `reconcile`).
  Credits are added in the same transaction as the move to `succeeded`, once only (the ledger is checked by payment id), so a
  replayed callback or a late status check never credits twice. A payment that settles after it expired is credited and marked
  `purchase_late`; one that looks wrong (amount or currency differs) is held for review instead.
- **Callbacks are verified, then re-checked.** Campay callbacks carry an HS256 JWT signed with the webhook key; Fapshi callbacks
  carry `x-wh-secret`; Stripe uses its signed `Stripe-Signature`. A verified callback is stored, then the worker asks the provider
  for the status before acting, so a forged or stale body cannot move money. Fapshi does not retry webhooks, so the reconciliation
  job asks every open payment for its status every 2 minutes and settles nothing until 60 seconds after the last update.
- **Idempotency at our edge.** `POST /billing/checkout` needs an `Idempotency-Key`; the same key returns the same payment, which
  covers Fapshi's missing key. The provider router sends MoMo and Orange Money to Campay, and to Fapshi only when Campay certainly
  did not take the request.
- **Stripe API version pinned to `2026-11-18.endive`** (the version of the stripe SDK in the lockfile; change both together).
  Cards use hosted Checkout only: no card data ever reaches MediaDispatch.
- **Credits are an append-only ledger** per tenant and kind (AI, SMS, SEO, video) with a running balance under an advisory lock.
  Metered actions debit before the work and refund automatically when it did not happen (SMS not sent, broadcast cancelled).
- **Invoices** are numbered from one database sequence (`DS-YYYY-nnnnnn`), keep a frozen snapshot of buyer and seller, and are
  printed to PDF by the worker. Empty fields stay empty: the tax ID (NIU) and trade register (RCCM) are never invented.
- **XAF plan prices stay unset.** Plans show "prices being set" and are not charged; credit packs carry sample prices and can be
  bought only in `PAYMENTS_MODE=sandbox`.
- **SMS through a gateway with safe failover.** Africa's Talking first (Twilio as the alternative), moving to the next provider
  only when the message certainly was not taken. Marketing SMS go only to contacts with recorded consent; STOP, STOPALL, ARRET and
  ARRETER opt out (START, OUI, REPRENDRE opt back in); quiet hours 21:00 to 08:00 Africa/Douala hold marketing messages until
  morning. Delivery reports and inbound messages are verified (Twilio signature, token path for Africa's Talking).
- **The AI gateway is pluggable, with Claude as the default provider.** Answers come back as structured JSON; server-side
  fallbacks are on, so a declined request is retried on a fallback model and marked as such. The brand voice system prompt is
  built only from the brand kit, in a fixed order, so the prompt cache keeps working. Text supplied by users is wrapped and treated
  as material, never as instructions. Every answer passes a safety and brand filter (no invented testimonials, no unsourced
  statistics, no guarantees without approval, no emoji as icons, VERIFY items blocked); a person accepts each draft.
  Organisations may add their own Anthropic key (sealed with the master key, last four characters shown); text then bills to them.
- **The SEO crawler is polite and refuses private targets.** Same site only, robots.txt honoured, a delay between requests, a page
  cap, and URLs that resolve to private, loopback or link-local addresses are refused before any request (server-side request
  forgery guard). Keyword volumes and positions come from DataForSEO, speed from PageSpeed Insights; in sandbox mode, from a built-in
  fixture website and fixed sample numbers.
- **Maps load only when switched on.** Google Maps origins join the content security policy only when `GOOGLE_MAPS_ENABLED=true`;
  otherwise a simple drawn map is shown. The engagement heatmap shows counts per region only, never a single contact.
- **Every mode defaults to sandbox and production refuses sandbox.** `PAYMENTS_MODE`, `SMS_MODE`, `AI_MODE` and `SEO_MODE` are
  `sandbox` unless set; API and worker refuse to start in production with any of them in sandbox, or with Campay in demo.

## Consequences

- No real money, SMS, AI calls or paid search data are used anywhere in this version; switching any of them on needs the
  provider accounts, the keys in the environment and Carl's go-ahead.
- Plan prices in XAF, the seller's NIU and RCCM, and the foreign entity's country for Stripe remain open decisions for Carl.
- Three md_system uses were added in `packages/growth` (locating a payment or SMS from a provider callback, releasing held SMS,
  finding sites due for rank checks). They are registered in `docs/security/SYSTEM-ROLE-USES.md` and guarded by tests.

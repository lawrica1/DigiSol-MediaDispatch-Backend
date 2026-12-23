# @md/payments

Payment Service rules and provider adapters (sub-phase 3.5). No database access: the API and the worker own storage.

- **State machine** (`state.ts`): initiated → pending → succeeded | failed | expired; succeeded → refunded. A success
  reported after we expired a payment is accepted and flagged as late (money moved). Repeats are no-ops.
- **Campay** (default MTN MoMo / Orange Money rail): token auth, push collect, status, withdraw refunds, JWT-signed
  callbacks. Callbacks are hints; every one is confirmed with a status call before crediting.
- **Fapshi** (second rail, hosted-link fallback): no idempotency and no webhook retry, so a timed-out create is looked up
  by our id (`GET /transaction/{userId}`), status polls stay under 6 per minute per transaction, and the webhook
  (static `x-wh-secret`) is only a hint.
- **Stripe** (cards, behind `STRIPE_ENABLED`): hosted Checkout Sessions with idempotency keys; signed webhook events are
  authoritative. The API version is the one the installed SDK release is built for.
- **Router**: Campay then Fapshi; failover only when a create never reached the provider (`not_sent`). Ambiguous
  failures keep the payment open so nobody is charged twice.
- **Reconciliation**, **credits** (append-only ledger maths), **invoices** (numbering, tax, printable bilingual page).
- **Sandbox** (`PAYMENTS_MODE=sandbox`, refused in production): an in-process stand-in that speaks the providers' wire
  formats, so the real adapters run on top of it. Numbers ending in 0 decline; others approve after 3 seconds.

Tests replay recorded Campay demo, Fapshi sandbox and Stripe webhook payloads (`test/fixtures/`).

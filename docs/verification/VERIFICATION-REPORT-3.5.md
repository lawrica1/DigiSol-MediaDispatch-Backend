# Verification Report · Phase 3, sub-phase 3.5 Money, messaging, AI and SEO

**Project:** DigiSol MediaDispatch · **Owner:** Office of the CVO · **Date:** 12 December 2026 · **Gate:** 3.5 (awaiting CVO approval)
**Inputs:** Build plan v1.0 (gates 3.0 to 3.4 approved), design pack v1.0, SDD v1.0, Phase 2 research dossier and Phase 3 research
(the separate 3.5 research step was waived by the CVO on 12 December 2026).

## 1. Result

All 11 CI steps pass on a clean run (`infra/scripts/ci-local.sh` with `TURBO_FORCE=true`, nothing from cache): install, secrets scan,
dependency audit, formatting, build, lint, type check, unit, integration, OpenAPI drift and browser end-to-end.
Logs: `docs/verification/3.5-ci-run/`.

| Suite | Tests | Result | Coverage (lines) |
|---|---|---|---|
| Unit: `@md/payments` (new: state machine, Campay, Fapshi and Stripe adapters against recorded provider replies, router, reconciliation, invoices, credits, sandbox) | 41 | pass | 98.8% (state machine and reconciliation 100% lines and 100% branches) |
| Unit: `@md/sms` (new: Africa's Talking and Twilio, safe failover, STOP/ARRET, quiet hours, segments) | 12 | pass | 100% |
| Unit: `@md/ai-gateway` (new: Claude provider, sandbox provider, brand voice prompt, safety and brand filter, pricing) | 10 | pass | 98.9% |
| Unit: `@md/seo` (new: crawler on the fixture website, audit rules, DataForSEO and Google adapters, social and local checks) | 8 | pass | 98.2% |
| Unit: `@md/growth` (new: shared billing, SMS and SEO logic, md_system register guard) | 13 | pass | 94.4% |
| Unit: other packages (`engage`, `connectors`, `publishing`, `core`, `preflight`, `media`, `studio`, `creative-library`, `api`, `worker`, `web`) | 331 | pass | 87.9 to 100% (web: see note) |
| Integration: database (RLS attacks on every table incl. the new ones, migrations down and up, seed) | 15 | pass | n/a |
| Integration: API on real PostgreSQL 16 + TimescaleDB + Redis + S3 (all earlier suites + 18 new: checkout, callbacks, reconciliation, invoices, credits, places, contacts and consent, SMS broadcasts and quiet hours, AI tools, SEO) | 116 | pass | n/a |
| Integration: worker with real BullMQ (earlier suites + 4 new: invoice PDF, stored Campay callback, inbound SMS and delivery reports, held SMS release and rank scheduling) | 30 | pass | n/a |
| Integration: `@md/media` and `@md/studio` (unchanged) | 17 | pass | n/a |
| Browser E2E: Playwright + axe, real API and worker, fresh database (earlier suites + 3 new) | 60 | pass | n/a |
| **Total** | **653** | **0 failed** | |

The three test targets set in the build plan for 3.5:

| Target | Evidence | Status |
|---|---|---|
| Payment state-machine tests at least 85% coverage | `packages/payments` state machine and reconciliation: 100% lines, 100% branches; package 98.8% lines, 89.5% branches | Met |
| Campay demo and Fapshi sandbox replays | Adapter tests replay recorded Campay (demo) and Fapshi (sandbox) replies: collect, status, callbacks, refusals, timeouts; API integration settles a Campay payment from a signed callback and a Fapshi one through its adapter, and stores a replayed callback once | Met |
| Stripe webhook replay | Signed `checkout.session.completed` replayed: credited once; a bad signature is refused (401); the browser test pays by card through the checkout page | Met |
| Crawler finds every seeded issue with zero false positives | `packages/seo` test "finds every seeded issue and nothing else" on the fixture website (23 issues across 24 rules); the API audit returns the same 23 | Met |

New browser journeys (`apps/web/e2e/shell.spec.ts`):
- **Mobile money:** the owner picks a credit pack, pays with MTN Mobile Money, approves on the (test) phone; the screen shows the
  credits added; payment history lists it and Invoices & Receipts shows a paid receipt.
- **Card:** the owner pays by card, lands on the test checkout page, pays, and is brought back to the payment in history.
- **Every new screen with data:** all 26 new screens (Billing 5, Audience & Geo 5, AI Hub 7, SEO 9) open in the sample workspace
  with **0 serious or critical accessibility issues** and no console errors. French labels are checked on Billing.

Dependency audit (production): 0 known vulnerabilities. Secrets scan: 0 findings. OpenAPI: 221 paths / 274 operations, no drift.

Note: web unit coverage counts only pure modules; the 26 new screens are covered by the browser run above.

## 2. Definition of done for 3.5 (from the build plan)

| Item | Evidence | Status |
|---|---|---|
| Payment Service state machine with Campay, Fapshi and Stripe adapters | `packages/payments`; ADR 0012; integration and browser tests | Done (sandbox only, §5) |
| Reconciliation job | Worker `payment-reconcile` every 2 minutes; settles only 60 s after the last update; API integration test | Done |
| Invoices (PDF) and credits | Numbered `DS-YYYY-nnnnnn`, frozen buyer and seller, PDF by the worker, empty fields never invented; append-only credit ledger with automatic refunds | Done |
| Billing, 5 tabs | Plan & Usage (buy credits), Payment Methods, Invoices & Receipts, Credits, Payment History, plus the test checkout page | Done |
| SMS gateway: Twilio, Africa's Talking, failover, STOP/ARRET, quiet hours | `packages/sms`; broadcasts only to consented contacts; quiet hours 21:00 to 08:00 Douala; inbound STOP and delivery reports verified | Done (sandbox only) |
| Google Maps features and Audience & Geo, 5 tabs | Location Tagging, Store & Branch Locator, Geo-Targeted Campaigns, Engagement Heatmap (per region only), Contact Lists with SMS; Google Maps when switched on, a drawn map otherwise | Done |
| AI Gateway (Claude default, pluggable, credits, safety filter, brand voice) and AI Hub, 7 tabs | Copywriter, Image Generator, Voice-over, Hashtag & Caption Optimizer, Translator, Provider Keys & Usage, Prompt Library | Done (sandbox provider in tests) |
| SEO & Discoverability, 9 tabs, crawler, DataForSEO and Google adapters, fixture website | SEO Overview, Site Audit, Keyword Research, Social Search Optimizer, Rank Tracking, Local SEO, AI Search Visibility, Recommendations & Tasks, SEO Reports | Done |
| Tests named in the plan | §1 table of targets | Done |
| axe on every new screen, EN/FR | 26 screens, 0 issues; about 480 new keys per language, parity check | Done |

## 3. What works now (for a non-technical tester)

Everything runs in **test mode**: no money moves, no SMS is sent, AI answers come from a built-in test model and SEO numbers from a
sample website. Each screen says so in a yellow banner. Open the workspace **"Mboa Foods SARL · sample data"** to see data.

1. **Billing (owners):** see your plan, usage and credit balances; buy a credit pack with MTN Mobile Money, Orange Money or a card;
   approve on your phone (in test mode a number ending in 0 is declined); download receipts as PDF; see every credit movement and
   every payment with its history; save mobile money numbers; fill in the details printed on invoices.
2. **Audience & Geo:** add your shops and branches with hours and a map position; tag posts with a place; aim a campaign at regions,
   cities or a radius around a place; see how many contacts you have per region; keep contact lists with recorded SMS consent and send
   an SMS to a list (cost shown first, opted-out people skipped, messages held during quiet hours, a broadcast can be cancelled).
3. **AI Hub:** write post variants from a brief, get a caption with hashtags, translate between English, French and Cameroonian Pidgin
   (Pidgin marked for review), make images and voice-overs into the Media Library, save prompts, and see AI use and cost; owners can
   add their own Anthropic key. Every draft is checked against brand rules, and a person accepts it before use.
4. **SEO:** follow a website, run an audit and see issues grouped by severity with a health trend; research keywords; score a caption
   for in-app search; track keyword positions; check each place's listing and whether name, address and phone match elsewhere; ask an
   AI assistant a customer question and see if your brand is named; work through tasks; print a monthly report.

Screens: `docs/verification/3.5-screens/` (132 images from the clean run: the 26 new screens with sample data, the checkout journey, and
the earlier screens re-taken in the same run).

## 4. Security review

Reviewed: the 72 new routes for tenant and workspace isolation and permissions (billing is owner only; contacts are hidden from
analysts), the payment and SMS callbacks, the checkout and test checkout pages, invoice files, AI prompts and keys, the crawler's
network access, and the content security policy for maps. The security checklist was followed by hand. Found and fixed during 3.5:

| # | Finding | Severity | Fix | Proof |
|---|---|---|---|---|
| S1 | The invoice PDF job stopped on an invoice whose saved seller details used another field name | Low (availability of one document) | Seed fixed; the renderer prints only the values it has and leaves the rest blank, never guessing | Worker integration test |
| S2 | The test checkout page read the browser address during the first render | Low (robustness) | Reads the reference through the router; any reference that is not 6 to 80 safe characters shows "not valid" | Browser test |
| S3 | Voice-over picked a voice that cannot speak the default language, so the form could not be sent | Low (usability) | Picks a voice that speaks the chosen language, and the language the voice speaks when you have not chosen | Browser sweep |
| S4 | Receipt buttons had a screen-reader name that did not contain their visible word | Low (accessibility) | Name is now "Receipt DS-…" | axe in the browser sweep |

Controls confirmed: every new table is under row-level security (RLS attack tests cover them); payment callbacks are verified
(Campay JWT, Fapshi secret header, Stripe signature) and then re-checked with the provider before anything changes; a replayed callback
or status check never credits twice; checkout needs an idempotency key; card data never reaches MediaDispatch (hosted checkout only);
SMS go only to consented contacts and STOP/ARRET is honoured at once; SMS callbacks are verified (Twilio signature, token path for
Africa's Talking); phone numbers are masked in lists; the crawler refuses private, loopback and link-local addresses before any request
and honours robots.txt; customer text sent to the AI is wrapped and treated as material, not instructions; own AI keys are sealed with
the master key and only the last four characters are ever shown; tokens and keys never appear in logs or errors; Google Maps origins
are added to the content security policy only when maps are switched on; every mode defaults to sandbox and production refuses sandbox.
The three new md_system uses are registered in `docs/security/SYSTEM-ROLE-USES.md` and guarded by the register tests.

Residual risk: none new beyond §6.

## 5. Decisions and deviations (Carl may change any of these)

- **No real money, SMS or paid data.** Payments, SMS, AI and SEO run in sandbox. Going live needs the provider accounts and keys
  (Campay, Fapshi, Stripe on the foreign entity, Africa's Talking or Twilio, Anthropic, DataForSEO, Google) and your go-ahead.
- **XAF plan prices are still open.** Plans show "prices being set" and are not charged. Credit packs carry sample prices
  (for example 500 AI credits at FCFA 5,000) and can be bought only in test mode. Please confirm the real prices.
- **Invoice details still open:** the seller's tax ID (NIU) and trade register number (RCCM) are left blank until provided, and the
  foreign entity's country for card payments is still to be chosen.
- **Campay first, Fapshi as fallback** for mobile money, as you decided; Fapshi is used only when Campay certainly did not take the request.
- **Africa's Talking first, Twilio as the alternative** for SMS (`SMS_PRIMARY` can swap them).
- **AI:** Claude (`claude-opus-5-5`) is the default text provider with server-side fallbacks on; open voices (Piper/Kokoro) are offered
  when a self-hosted voice server is configured. Pidgin translations are marked for review by the Business Development Manager.
- **Stripe API version pinned** to `2026-11-18.endive` with the SDK in the lockfile.
- **One ADR** records these choices: `docs/adr/0012-money-messaging-ai-seo.md`.

## 6. Limits of this verification (honest list)

1. **Providers:** Campay, Fapshi, Stripe, Africa's Talking, Twilio, Anthropic, DataForSEO and Google were tested with recorded replies and
   the built-in sandboxes, not live accounts. Each needs a short live check with DigiSol's accounts before production.
2. **Google Maps** was verified with the drawn-map fallback; the Google map itself needs a browser key to check.
3. **Cameroon Law 2024/017:** consent is recorded and honoured in the product; the authorisation to process personal data and the
   hosting transfer still need the lawyer's sign-off noted in the research.
4. **Browsers:** Chromium only; Firefox, WebKit and mobile join in 3.7, with load tests.
5. **One earlier test was unsteady once:** the 3.3 doodle "select and move" browser test missed its click in one full run during 3.5
   and passed in every run before and after (including both clean CI runs). It is watched and will be hardened in 3.7.
6. **Next.js 16.5.x** security patch is expected on 15 December 2026; upgrade and re-run CI when it ships.

## 7. Next

After your approval of gate 3.5: sub-phase 3.6, admin and desktop (Team & Access, Security & Audit with Law 2024/017 export and
deletion, Settings with signed webhooks and developer keys, Super Admin), and the downloadable zip of desktop installers (Tauri 2).

# ADR 0011 · Plan, engage and measure: metrics, approvals, inbox replies, boosts and notifications

**Status:** accepted (sub-phase 3.4) · **Date:** 12 December 2026 · **Owner:** Office of the CVO

## Context

Sub-phase 3.4 adds Campaigns (with Boost & Paid Ads), Calendar & Scheduler, Approvals & Workflow, the Unified Inbox, Analytics &
Reports, Notifications and Clients & Portfolio. Platform rules found in the 3.4 research (docs/research/PHASE-3.4-RESEARCH.md)
shape most choices: Meta reports views instead of reach since 15 June 2026, WhatsApp replies are free only inside the 24-hour
window and paid beyond 1,000 a month, X charges per read, YouTube replies cost 50 quota units, and TikTok comments have no public API.

## Decision

- **Two kinds of metric rows in one Timescale hypertable.** Account metrics are daily additive rows (no post); post metrics are
  lifetime snapshots, and a period counts each post once at its highest snapshot. API and worker read the same report model
  (`@md/engage` analytics-data), so the screen, CSV, XLSX and PDF always agree.
- **Approval gate in scheduling.** When an active workflow applies to a post, scheduling is refused until the current revision is
  approved. Editing a post cancels pending approvals and raises the revision, so an old approval never covers new text. Nobody but a
  workspace manager decides their own request; the screen does not offer it either.
- **Client review links without accounts.** 32 random bytes, only the SHA-256 hash stored, 7 days, one decision, revocable, rate
  limited per address, `no-store` and `no-referrer`. The token lookup is the one md_system use of the API in 3.4 (registered).
- **Replies through their own queue (`md-engage`) with one attempt.** A reply that may or may not have reached the platform is never
  retried automatically: the person sees a plain reason and retries after checking. WhatsApp outside the window needs an approved
  template; paid service replies show their cost first and need a click to accept it. X inbox sync is off unless switched on.
- **Boosts are Meta only, need two different people, and spend nothing in this version.** `ADS_MODE=sandbox` is the default;
  the worker fails any boost that is not marked sandbox, with "Nothing was spent". Live spend needs Carl's go-ahead and an ad account.
- **Own calendar, own holidays.** Africa/Douala by default; Cameroon public holidays are a shared table (moon-dependent dates marked
  estimated until confirmed).
- **Notifications are routed once, in `@md/publishing` notify.** In-app is always kept; email follows the person's choice, waits for
  the 07:00 digest or the end of quiet hours, except critical events. Every delivery is logged (addresses masked in the Delivery Log).
- **Reports:** PDF printed by the offline Chromium renderer (JavaScript off, every request blocked), XLSX by write-excel-file, CSV as
  a zip of one file per table. Files are stored per tenant and handed out as 7-day links.

## Consequences

- Seeded "sample data" channels have no account behind them: analytics and the inbox show sample figures, and replies there are
  refused with a plain message. Real channels reply through the connectors.
- Live ad spend, X inbox reads and paid WhatsApp replies each have a cost owner to agree before they are switched on in production.

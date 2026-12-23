# Sub-phase 3.4 research: plan, engage, measure

Date: 12 December 2026 · Owner: Office of the CVO · Rule: research before build.

Scope (build plan): Campaigns (incl. Boost & Paid Ads with two-person approval), Calendar & Scheduler, Approvals & Workflow
(guest review links), Unified Inbox (WhatsApp 24-hour window), Analytics & Reports (Timescale metrics, PDF/XLSX scheduled
reports), Notifications, Clients & Portfolio, plus Campaign Pulse and Delivery Log deferred from 3.2.

## Findings

| # | Topic | Finding (checked 12 Dec 2026) | Source |
|---|---|---|---|
| F1 | Meta API version | Graph API and Marketing API **v26.0** shipped 29 Jul 2026. v26 removes Instagram Explore placement, poll ads and the Messenger Stories placement; v20 removed 24 Sep 2026, v21 on 21 Jan 2027. | developers.facebook.com/blog/post/2026/07/29 |
| F2 | Facebook Page insights | Reach and impression metrics (`page_impressions_unique`, post reach, `page_posts_impressions*`, unique video views) were **deprecated 15 Jun 2026**. Replacements: `page_total_media_view_unique`, `post_total_media_view_unique`. Paid/viral/organic splits have no replacement. | Supermetrics and Coupler change notes; Meta deprecated-metrics page |
| F3 | WhatsApp pricing | From **1 Oct 2026** service (free-form) replies in the 24-hour window are charged again after the first **1,000 per month per number**, and utility templates sent inside the window are charged. Outside the window only approved templates can be sent. | Twilio notice Oct 2026; Meta pricing page |
| F4 | Instagram | Instagram API with Instagram Login covers comments, comment moderation, private replies and messaging webhooks; messaging follows the 24-hour window (human-agent tag extends to 7 days). | Instagram Platform docs |
| F5 | LinkedIn | Community Management API: organization posts, comments (socialActions) and share statistics with `r_organization_social` / `w_organization_social`; versioned header (202605 already used in 3.2). | learn.microsoft.com LinkedIn marketing docs |
| F6 | X | Pay-per-use: **$0.005 per post read**, $0.010 per user lookup, $0.015 per post created ($0.20 with a URL); 3 M reads per month cap. Reading mentions for the inbox costs money on every sync. | docs.x.com pricing |
| F7 | YouTube | `commentThreads.list` 1 unit, comment reply **50 units**, 10,000 units per day per project (uploads have their own 100 per day). | developers.google.com YouTube quota |
| F8 | TikTok | Public APIs cover posting and basic video stats; organic comment management is not offered to general apps (Business partner access only). **VERIFY with TikTok when the app is reviewed.** | TikTok API for Business help; Phyllo 2026 guide |
| F9 | TimescaleDB | Latest **2.28** (29 Jul 2026): `ADD COLUMN` on continuous aggregates, lighter refreshes; supports PostgreSQL 16 to 18. Dev image here runs 2.24 on PG 16.11. | tigerdata.com blog |
| F10 | XLSX | `exceljs` last released Dec 2024 and pulls old `unzipper`/`archiver`; `write-excel-file` 4.1.13 (MIT) released Dec 2026 with two small dependencies. | npm registry |
| F11 | Calendar | FullCalendar 7.1 (MIT core) is available, but the plan needs month, week, list and a holiday overlay only. `date-holidays` data is CC-BY-SA. | npm registry |
| F12 | Cameroon holidays 2027 | 1 Jan, 11 Feb (Youth Day), 9 Mar (end of Ramadan, est.), 26 Mar (Good Friday), 1 May, 6 May (Ascension), 16 May (Eid al-Adha, est.), 20 May (National Day), 15 Aug (Assumption), 25 Dec. Islamic dates are fixed by decree each year. | officeholidays.com, qppstudio.net |

## Decisions for 3.4

| # | Decision |
|---|---|
| D1 | Meta connectors move to **v26.0**. Analytics stores the new media-view metrics; deprecated reach splits are not shown (the screen says why). |
| D2 | Unified Inbox shows the **WhatsApp 24-hour window** with a countdown. Free-form replies only inside the window; outside it, approved templates only. A cost line shows when the month's free 1,000 service replies are used up. |
| D3 | **X inbox sync is off by default** and counts against the tenant's X monthly cap (3.2); each sync records its read cost in the credit ledger. |
| D4 | **YouTube replies** use a daily quota counter (50 units each) shared per project; the composer warns before the budget runs out. |
| D5 | **TikTok comments** are not synced; the inbox links to the post in TikTok and says why (F8). |
| D6 | **Boost & Paid Ads: Meta only in 3.4** (boost an existing post through the Marketing API). Any spend needs **two different people** to approve (requester cannot approve), a budget in the ad account currency and an end date. Sandbox mode in development and tests; real spend stays off until Carl gives the go-ahead. Google and TikTok Ads stay listed as later. |
| D7 | Metrics stay in the **Timescale hypertable**; daily roll-ups are `time_bucket()` queries under row security. Found while building: TimescaleDB refuses continuous aggregates on tables with row security, and a roll-up outside it could mix tenants. Production uses 2.28 (dev image upgrade with the 3.7 infrastructure work). |
| D8 | **Reports:** PDF through the existing headless Chromium renderer, XLSX through `write-excel-file`; scheduled reports are BullMQ repeatable jobs that email a signed download link. |
| D9 | **Calendar** is our own accessible month / week / list view (keyboard and screen reader), default time zone **Africa/Douala**, with a Cameroon holiday table we own: fixed dates computed, Easter-based dates computed, Islamic dates seeded as estimates that an admin confirms. |
| D10 | **Guest review links:** random token stored only as a hash, scoped to one approval, expires in 7 days, revocable, rate-limited, view + comment + approve or request changes only, every action audited. |
| D11 | **Notifications** reuse SSE (in-app) and the mail queue; per-person rules for which events, quiet hours and a daily digest. |
| D12 | **Clients & Portfolio** apply to client workspaces only (no cross-posting with internal workspaces, separate reports). |

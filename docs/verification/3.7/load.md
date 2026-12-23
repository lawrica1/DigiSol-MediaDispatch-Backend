# Load test (sub-phase 3.7)

**Result: passed** on 13 December 2026, run 3 (`infra/load/run-load.sh`). Raw output in `docs/verification/3.7/load/`.

## Targets (build plan)

| Target                                                      | Measured                                                                                              | Result |
| ----------------------------------------------------------- | ----------------------------------------------------------------------------------------------------- | ------ |
| 500 people using the app at once: p95 response under 300 ms | p95 **83 ms** (median 22 ms, p99 134 ms), 28,407 requests, **0 errors**                               | Pass   |
| 10,000 posts scheduled for the same minute: 0 lost jobs     | **10,000 of 10,000 published**, 0 lost, 0 failed; first at 0.16 s after the minute, last at **113 s** | Pass   |

## How it was run

- One machine with 4 CPUs and 15 GB memory ran everything at once: PostgreSQL with TimescaleDB, Redis, two API
  processes (as production runs two API containers), **one** worker process (production runs three), and k6 with
  500 virtual users. Production has 8 vCPUs and no load generator, so these numbers are on the safe side.
- Sample data only: a fresh database with the fictional seed, sandbox platforms (`CONNECTORS_MODE=sandbox`), so
  nothing reached a real platform.
- Step 1, `schedule.js`: 120 virtual users created and scheduled 10,000 posts through the API with organisation API
  keys, all due at the same minute (about 53 posts a second, 20,000 requests, 0 errors).
- Step 2, `browse.js`: 500 virtual users, ramped up in 30 s, held for 2 minutes while the 10,000 posts fell due,
  then ramped down. Each user opens one of five busy screens through the API (posts list, channels, campaigns,
  Analytics overview, scheduled posts) and reads it for 1.5 to 3.5 seconds, as a person would.
- Step 3, `verify.mjs`: watched every post until each had a final state.

## Problems found and fixed

| Run | Finding                                                                                                                                                                                                                                                   | Fix                                                                                                                                                                                                                                                   |
| --- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1   | The test asked for 100 organisation API keys; the product allows 50 active keys                                                                                                                                                                           | Test uses 50 keys (500 users share them at about 4 requests a second per key; the per-key limit is 10)                                                                                                                                                |
| 2   | 20 % of requests refused: an organisation API key with `analytics:view` got "forbidden" on Analytics, and the same happened on other screens whose services check permissions again inside (campaigns, calendar, approvals, inbox, billing, geo, AI, SEO) | Services now apply the same rule as the request check: an API key's scopes decide (`allowed()` in `apps/api/src/services/engage-common.ts`). Integration test added in `apps/api/test/admin.int.test.ts`                                              |
| 3   | With Analytics working, p95 rose to 752 ms: the overview recomputes totals and top posts over 10,000 posts on every request, on a 4-CPU host that is also publishing                                                                                      | The overview is kept for 60 seconds per workspace and period in each API process (insights are synced every 15 minutes, so a minute of delay changes nothing a person relies on); the load test now runs two API processes like production. p95 83 ms |

## Notes

- Creating posts in bulk (step 1) answered in 1.1 s on average with 120 clients writing at once, which is the
  machine's write rate (about 105 requests a second) divided by the queue of clients; it is not a normal user path
  and has no target in the build plan. NFR-03 (writes under 800 ms at p95) is met at normal load: posts are created
  one at a time in the app.
- Publishing 10,000 posts took 113 s with one worker. Each worker publishes up to `PUBLISH_CONCURRENCY` posts at a
  time; three workers in production finish the same burst in about a third of the time (runbook R9).

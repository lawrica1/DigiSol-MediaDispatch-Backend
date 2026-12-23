# Phase 3.2 Publishing core: platform research

Owner: Office of the CVO. Checked: 2026-12-09. Builds on `PHASE-3-RESEARCH.md` (F14) and the Phase 2 Research Dossier.

Every number below is used by `packages/connectors/src/limits.ts` (the single source of truth for Preflight and the
connectors) and is seeded into the `platform_limits` table with its source URL and check date. When a primary
source was unreadable, the row says so and the value is marked `confidence: "medium"`; Preflight treats those as
warnings rather than blocks.

## R1. Per-platform publishing facts

| # | Platform | Fact used in code | Primary source | Confidence |
|---|---|---|---|---|
| P1 | Facebook Page | Text/link: `POST /{page_id}/feed` (`message`, `link`). Photo: `POST /{page_id}/photos` (`url`). Scheduling native: `published=false` + `scheduled_publish_time` 10 min to 30 days ahead. Permissions `pages_manage_posts`, `pages_read_engagement`; `publish_video` for video. | [Pages API: Posts](https://developers.facebook.com/documentation/pages-api/posts) | High |
| P2 | Facebook Page video | Resumable upload `POST /{app_id}/uploads` then `POST /upload:{session}` (`file_offset`), then `POST /{page_id}/videos` with the handle. Only `video/mp4` listed. | [Video API publishing](https://developers.facebook.com/docs/video-api/guides/publishing) | High |
| P3 | Facebook Reels | `POST /{page_id}/video_reels` phases start → upload (rupload.facebook.com, `file_url` allowed) → finish `video_state=PUBLISHED`. 9:16, min 540x960, 24–60 fps, **3–90 s**, AAC 48 kHz. **30 API-published reels per Page per rolling 24 h.** | [Reels publishing](https://developers.facebook.com/documentation/video-api/guides/reels-publishing) | High |
| P4 | Instagram | Container then `media_publish`. Image **JPEG only, ≤ 8 MB, aspect 4:5 to 1.91:1, width 320–1440 px, sRGB**. Reels MOV/MP4, H.264/HEVC, 23–60 fps, ≤ 1920 px wide, ≤ 25 Mbps, **3 s–15 min, ≤ 300 MB**. Carousel ≤ **20** items, no reels in carousels. Caption ≤ **2,200** chars, ≤ **30** hashtags, ≤ **20** @mentions. Container expires in **24 h**. Publishing cap 100/24 h (we budget 50). | [IG User Media](https://developers.facebook.com/documentation/instagram-platform/instagram-graph-api/reference/ig-user/media), [Content publishing](https://developers.facebook.com/documentation/instagram-platform/content-publishing) | High |
| P5 | Threads | 500 chars, 250 posts/24 h, carousel 2–20, image JPEG/PNG ≤ 8 MB, video ≤ 5 min ≤ 1 GB. | Phase 2 dossier (Threads API docs) | High |
| P6 | WhatsApp (Cloud API) | Business-initiated messages only with an approved template outside the 24 h window; opt-in (consent) required per contact. Image ≤ 5 MB, video ≤ 16 MB (H.264 Main, no B-frames, AAC). Status and Channels are **not** API-postable: MediaDispatch offers a hand-off (download + deep link), state `handoff_pending`. | Phase 2 dossier; Creative Studio Phase 0 dossier | High |
| P7 | X | `POST /2/tweets`. Media: up to **4 photos or 1 GIF or 1 video**. Image JPG/PNG/GIF/WEBP ≤ **5 MB**; GIF ≤ **15 MB**; video **0.5 s–20 min (≤ 8 GB)** on default accounts, ≤ 1280x1024, aspect 1:3–3:1, ≤ 60 fps, AAC-LC. Video via chunked `POST /2/media/upload/initialize` → `/{id}/append` → `/{id}/finalize`. Text 280 weighted chars. Cost $0.015/post, $0.20 with a URL (shown in Preflight as a cost note). | [X media best practices](https://docs.x.com/x-api/media/quickstart/best-practices), [chunked upload](https://docs.x.com/x-api/media/quickstart/media-upload-chunked) | High (rate limits: medium, secondary) |
| P8 | LinkedIn | Posts API `POST /rest/posts`, headers `Linkedin-Version: 202605` and `X-Restli-Protocol-Version: 2.0.0`. Videos API `initializeUpload` → PUT parts of **4 MiB** (`uploadInstructions`) → `finalizeUpload` with ordered part ETags. Video **MP4, 3 s–30 min, 75 KB–500 MB**. Images API, image < 36,152,320 px, JPG/PNG/GIF. Commentary 3,000 chars. **Version 202601 sunsets 15 Jan 2027**, so 202605 is safe. Assets API is legacy: not used. | [Videos API](https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/videos-api), [Vector Assets API](https://learn.microsoft.com/en-us/linkedin/marketing/community-management/shares/vector-asset-api) | High |
| P9 | TikTok | `creator_info/query` before every post; privacy level chosen by the user from the returned list (no default); comment/duet/stitch toggles start off; commercial-content disclosure; consent text shown. Direct post `/v2/post/publish/video/init`, status `/v2/post/publish/status/fetch`. Unaudited apps: private-only, 5 users/day. ~15 posts/day/creator. | Phase 2 dossier (TikTok Content Posting API) | High |
| P10 | YouTube | `videos.insert` (resumable), 100 uploads/day per project quota; `status.selfDeclaredMadeForKids` and `paidProductPlacementDetails.hasPaidProductPlacement` set explicitly; unverified projects upload private-only. Title ≤ 100 chars, description ≤ 5,000 bytes. | Phase 2 dossier (YouTube Data API v3) | High |
| P11 | Pinterest | v5 `POST /v5/pins` (board_id, media_source image_url or video_id), video via `POST /v5/media`. Pin writes are in rate category **`org_write`: Trial 300/day per app, Standard 100/min per user per app**; universal Trial 1,000/day. Trial pins visible to the creator only. Title ≤ 100, description ≤ 800. | [Pinterest rate limits](https://developers.pinterest.com/docs/reference/rate-limits/) | High |
| P12 | Telegram | `sendMessage` text 1–4,096; `sendPhoto` photo **≤ 10 MB**, width+height ≤ 10,000, ratio ≤ 20, caption **0–1,024**; `sendMediaGroup` **2–10** items; multipart upload ≤ 50 MB; ~1 msg/s per chat, 20/min per group. | [sendPhoto](https://core.telegram.org/bots/api/methods/sendphoto), [sendMediaGroup](https://core.telegram.org/bots/api/methods/sendmediagroup) | High (50 MB, rate: medium, docs FAQ) |
| P13 | Google Business Profile | v4 `accounts.locations.localPosts.create`; `topicType` STANDARD / EVENT / OFFER; CTA `BOOK, ORDER, SHOP, LEARN_MORE, SIGN_UP, CALL`; media `mediaFormat: PHOTO` with `sourceUrl`. Product posts not creatable by API. Summary ≤ 1,500 chars. Quota: standard default, published on the Usage limits page (robots-blocked to our fetcher) → we budget 10 edits/min/location. | [Posts data](https://developers.google.com/my-business/content/posts-data), [FAQ](https://developers.google.com/my-business/content/faq) | Medium (quota) |

## R2. Libraries (versions checked on npm 2026-12-09)

| Package | Version | Use |
|---|---|---|
| bullmq | 6.7.13 | publish, media, mail and webhook queues; repeatable scheduler tick |
| ioredis | 6.1.1 | BullMQ connection (Redis 7) |
| undici | 8.14.1 | not added: Node 26 global `fetch` is undici already; connectors take an injected `fetch` so tests replay fixtures |

No new paid service is introduced in 3.2. Platform developer apps (Meta, X, LinkedIn, TikTok, Google, Pinterest,
Telegram bot) are free to register except X API usage, which was already in the approved design.

## R3. Decisions taken in 3.2 (inside the approved design, no stack change)

| # | Decision | Why |
|---|---|---|
| D1 | One `Connector` interface: `capabilities`, `validate` (platform rules), `publish`, `status`, `refreshToken`, `health`, `parseWebhook`. All HTTP goes through an injected `fetch`. | Same code path in tests (fixtures) and production. |
| D2 | **Fixtures are built from the documented request/response shapes above**, not recorded from live accounts: DigiSol has no approved platform apps yet (R2 risk in 3.0 plan). Each fixture names its doc URL. A `record` mode is provided so fixtures can be re-recorded against sandbox accounts once apps are approved. | Honest about what is verified. |
| D3 | Idempotency key = `sha256(postVersionId:revision)`; unique in `publish_jobs`. Before a retry the connector checks whether the post already exists (where the API allows a lookup) so a timeout after success never double-posts. | Platforms other than Campay-style APIs have no idempotency header. |
| D4 | Retry: exponential backoff with full jitter, base 30 s, cap 6 h, **8 attempts within 24 h**; non-retryable errors (validation, permission, policy) fail permanently at once and surface **Fix & retry**. Rate-limit errors honour `Retry-After` / reset headers. | Requirements: reliability rules (SDD v1.0). |
| D5 | A master post publishes as independent per-channel versions; the master status is `published` only if all succeed, `partially_published` if some do. | Partial success. |
| D5b | Native platform scheduling (Facebook) is not used: our scheduler owns timing so approvals, Preflight and cancellation stay authoritative. | Single source of truth. |
| D6 | Mail moves from `sendInBackground` to a BullMQ `mail` queue (5 attempts, backoff), with an in-process fallback only when Redis is down. | 3.1 follow-up. |
| D7 | Webhook receivers verify signatures (Meta `X-Hub-Signature-256` HMAC-SHA256 with app secret; Telegram secret-token header) before storing in `webhooks_in` (unique provider+event id) and enqueuing. | Replay-safe ingestion. |

# Research dossier · sub-phase 3.3 Creative Studio

Date: 9 December 2026 · Owner: Office of the CVO · Rule: research before build (SDD).
Scope: Creative Studio (9 tabs), Video Studio (7), Media Library (6), Brand Kits (6) = 28 screens.

## 1. Findings that change or confirm the plan

| # | Topic | Finding (checked 9 Dec 2026) | Decision |
|---|---|---|---|
| R1 | Canvas editor | Konva 10.13.0 (4 Dec 2026); react-konva 19.3.2 needs React 19.3+ (web runs 19.3.1). | Use Konva for the free layer (doodles, shapes, stickers, notes) on top of the template render. |
| R2 | Template rendering | The approved library renders with `r4.js` + `r4.css` (Phase 4, audit 16,480 renders, 0 fails). Re-drawing 220 masters in Konva would re-open an approved, audited design. | Keep r4 as the single renderer: masters render as real text in the DOM; the Konva layer sits above it. Locked elements (logo, Signal Arc, palette, type scale, safe zone) are not editable by construction. |
| R3 | Doodle tools | perfect-freehand 1.2.3 (Feb 2026, MIT); roughjs 4.6.6 (stable since 2023, MIT). | Use both, as planned. |
| R4 | Brand Check | Phase 4 `audit4.js` already measures contrast, min size, safe zone, overflow, Signal Arc and collisions in the browser. | Reuse it for the live render-level checks; add data-level checks (placeholder photo, VERIFY fields, consent, lexicon, banned words, rights expiry, AI label). |
| R5 | Export rendering | Server-side export must not depend on the user's browser. Playwright 1.65 / Chromium is already in the stack for tests. | Worker renders designs in headless Chromium with all network blocked (assets inlined), then encodes. |
| R6 | Image encoding | sharp 0.35.6 (libvips 8.18.8, mozjpeg, libwebp 1.6) installs from prebuilt binaries here. | sharp for JPEG/PNG/WebP with size targets (binary search on quality). |
| R7 | Video encoding | FFmpeg 8.1.x is current upstream; this build host has 6.1.1 (Ubuntu 24.04). fluent-ffmpeg is unmaintained since 2020. | Call `ffmpeg`/`ffprobe` directly with argument arrays (no shell, no wrapper). Presets from the approved Phase 5 LBX engine. Production image pins FFmpeg 8.1. |
| R8 | Virus scan | ClamAV 1.5.5 / 1.4.7 LTS (18 Nov 2026). Official image `clamav/clamav:1.5` runs clamd on TCP 3310 and detects EICAR here. Signature updates cannot reach database.clamav.net from this container (bundled DB dated 30 Nov 2026). | Worker streams each upload to clamd (`zINSTREAM`); file is unusable until clean. Production runs freshclam on its own schedule. |
| R9 | Object storage | Cloudflare R2: presigned GET/HEAD/PUT/DELETE, max 7 days, no POST-policy uploads, Content-Type is signed. Presigned URLs work only on the S3 API domain. | Browser uploads with a presigned PUT into `quarantine/`; worker scans, sniffs the real type, then promotes to `media/`. Content-Length is signed too. Dev and tests use SeaweedFS (S3 compatible); MinIO's community images are no longer published. |
| R10 | Content credentials | `@contentauth/c2pa-node` 0.12.3 (2 Dec 2026) with `Builder` and `LocalSigner`. | Sign AI-generated outputs (images and videos) with C2PA; a development certificate here, DigiSol's certificate in production (env). |
| R11 | Voice-over | Piper/Kokoro voices are hosted on Hugging Face, which this container cannot reach. FFmpeg here has `flite` (English only). | Voice provider interface: sandbox voice via flite for tests; Piper/Kokoro service URL in production (3.5 AI Gateway wires the paid options). |
| R13 | Generation prices (indicative) | LTX-2 Fast on fal: $0.04 per second at 1080p. Seedance 2.0 about $0.15 per second at 720p (Atlas Cloud, $0.125 to $0.18 across resellers); Seedance 2.0 Fast about $0.09 per second. Prices change often and carry promotions. | Price table lives in code with a USD→XAF rate in config (600 by default); every estimate is labelled "indicative" until Billing (3.5) confirms the credit price. Self-hosted voices (Piper/Kokoro) and template scenes cost 0. |
| R12 | AI scene and image generation | Providers (LTX-2.3, Wan 2.2, FLUX on on-demand GPU; Seedance/ElevenLabs paid) need DigiSol accounts and the AI Gateway (3.5). | 3.3 builds the provider interface, cost estimate (credits and XAF), budget block, and two providers: "Template scene" (real, no AI: a library frame with motion) and a sandbox AI provider. Live AI providers plug into the same interface in 3.5. |

## 2. Rules carried from approved decisions

- Library is core module data (CVO rule, 8 Dec 2026): seeded into `templates` (tenant_id NULL), read-only to tenants.
- Internal workspaces see DigiSol masters; client workspaces see Ad Studio masters with the client's brand kit.
- Placeholder photos are never publishable; Brand Check blocks export (Phase 0 decision). Real photos arrive in the completed system.
- Pidgin: 116 masters approved by the BDM; 50 masters stay EN/FR only (CVO, 8 Dec 2026).
- Low-bandwidth presets: Standard / Lite (720p ≤ 1 Mbps) / Ultra-lite (480p 450 kbps, Main profile, no B-frames, CRF 27); WhatsApp video ≤ 16 MB, image ≤ 5 MB. Heavy-motion misses warn, never block (CVO Option A).
- Logo: approved vector redraw (SVG) is the only logo source.

## 3. Sources

- react-konva release notes: https://raw.githubusercontent.com/konvajs/react-konva/master/RELEASE_NOTES.md
- ClamAV blog (1.5.5 / 1.4.7): https://blog.clamav.net
- Cloudflare R2 presigned URLs: https://developers.cloudflare.com/r2/api/s3/presigned-urls/
- FFmpeg 8.1 release: https://phoronix.com/news/ffmpeg-8.1-released
- fluent-ffmpeg status: https://dev.to/globaltechinfo/mediaforge-a-modern-typescript-ffmpeg-wrapper-fluent-ffmpeg-is-dead-long-live-mediaforge-5ajm
- C2PA Node.js: https://opensource.contentauthenticity.org/docs/c2pa-node
- LTX-2 Fast price: https://fal.ai/models/fal-ai/ltx-2/text-to-video/fast
- Seedance 2.0 cost per second: https://www.atlascloud.ai/blog/guides/seedance-2-cost-per-second
- Captions: libass renders the embedded IBM Plex Sans (woff2) when given as fontsdir (tested here).
- npm registry versions (konva, react-konva, perfect-freehand, roughjs, sharp, @aws-sdk/client-s3, @contentauth/c2pa-node, playwright-core), read 9 Dec 2026.

# Verification Report · Phase 3, sub-phase 3.3 Creative Studio

**Project:** DigiSol MediaDispatch · **Owner:** Office of the CVO · **Date:** 12 December 2026 · **Gate:** 3.3 (awaiting CVO approval)
**Inputs:** Build plan v1.0 (gates 3.0 to 3.2 approved), design pack v1.0, template library v1.0 (released
8 December 2026), Creative Studio Phase 0 dossier (WhatsApp limits, Cameroon bandwidth), Phase 3 research dossier.

## 1. Result

All 11 CI steps pass on a clean run (`infra/scripts/ci-local.sh` with `TURBO_FORCE=true`, nothing from cache): install, secrets scan,
dependency audit, formatting, build, lint, type check, unit, integration, OpenAPI drift and browser end-to-end.
Logs: `docs/verification/3.3-ci-run/`.

| Suite | Tests | Result | Coverage (lines) |
|---|---|---|---|
| Unit: `@md/creative-library` (released renderer checksums, document rules, LBX size estimates, captions, doodle geometry, move and resize) | 23 | pass | 87.9% |
| Unit: `@md/studio` (pricing and budgets, requests, storyboard, voice, video tools, sandbox AI image) | 22 | pass | 95.5% |
| Unit: `@md/media` (accepted types, size limits, file names, sniffing) | 7 | pass | 97.4% |
| Unit: `@md/web` (API client, CSP media origins, undo history, sizes, XAF, EN/FR parity of the 1,242 keys) | 36 | pass | see note |
| Unit: 3.1 and 3.2 packages (`core`, `connectors`, `preflight`, `publishing`, `api`, `worker`) | 201 | pass | 97.9 to 100% |
| Integration: database (RLS attacks, append-only audit, migrations down/up, seed) | 15 | pass | n/a |
| Integration: `@md/media` on real SeaweedFS (S3) and ClamAV | 4 | pass | n/a |
| Integration: `@md/studio` on real PostgreSQL, S3, ClamAV, Chromium, FFmpeg, including the **library audit in the app** | 13 | pass | n/a |
| Integration: worker with real BullMQ (3.2 queues + media and render queues, trash purge) | 8 | pass | n/a |
| Integration: API on real PostgreSQL 16 + TimescaleDB + Redis + S3 (3.1/3.2 suites + Studio, Media, Brand, Video) | 80 | pass | n/a |
| Browser E2E: Playwright + axe, real API and worker, fresh database (3.1/3.2 suites + 6 Studio tests, incl. Konva doodles) | 48 | pass | n/a |
| **Total** | **457** | **0 failed** | |

Library audit in the app: every one of the 220 masters in every size, language and colour version (16,480 renders) drawn by the
same code the Studio uses, with **0 Brand Check failures** and lowest contrast 4.73 : 1, matching the released library.
Wizard end-to-end: a new Content Creator goes from "What do you want to do?" to a checked, consented WhatsApp Status file in Lite
quality, downloaded, in **15.3 seconds** (limit 5 minutes), with 0 serious or critical accessibility issues at each of the 6 steps.
Doodle Tools on Konva: drawn, moved, nudged, erased and annotated in the browser test; editor and export match (0 of 1,919 painted pixels differ).
Dependency audit (production): 0 known vulnerabilities (Konva 10.14 and react-konva 19.3, both MIT, added). Secrets scan: 0 findings. OpenAPI: 89 paths / 111 operations, no drift.

Note: web unit coverage counts only pure modules (44.7% of the files it loads); the 28 new screens are covered by the E2E run.
Job runners (uploads, exports, video, AI images, queue dispatcher) are excluded from unit coverage because the studio, API and worker
integration suites drive them against real services.

## 2. Definition of done for 3.3 (from the build plan)

| Item | Evidence | Status |
|---|---|---|
| Creative Studio, 9 tabs, library as core module data (not a separate system) | Start Wizard, Template Library, Template Detail, Campaign Kits, Canvas Editor, Doodle Tools, AI Generate, Brand Check, Export & Resize; library served from `packages/creative-library` (ADR 0009) | Done |
| Internal workspaces see DigiSol masters, client workspaces see Ad Studio masters | API integration test; Template Library shows 190 DigiSol masters to the Technology Division | Done |
| Start Wizard | Goal, unit and activity, platforms and language, template, then the editor | Done |
| Canvas editor with locked parts, autosave every 5 s and on blur, 50-step undo | Logo, Signal Arc, palette, type scale, safe zone and grid locked; text, lists, photos and colour version editable; E2E checks autosave, undo and redo | Done (SVG layer, not Konva, §5) |
| Doodle tools | Pen, marker, rectangle, ellipse, line, arrow, note, eraser; sketchy style; drawn by the library's overlay code in editor and export | Done |
| Brand Check blocks export while a placeholder photo, a VERIFY field or missing consent remains | API integration (placeholder, consent, banned words); E2E shows the placeholder flag, then a pass after a real photo and consent | Done |
| Export & Resize with Standard, Lite, Ultra-lite and target size; messaging exports default to Lite | E2E: WhatsApp Status chosen, Lite pre-selected, file under 5 MB; studio integration renders all three presets | Done |
| LBX size and quality tests | `creative-library` estimate tests; studio integration encodes every preset within budget | Done |
| AI Generate with C2PA and an AI label | Sandbox provider: cost first, budget ledger, Content Credentials signed and checked, AI badge in the Media Library | Done (sandbox, §6) |
| Media Library, 6 tabs | All Assets, Folders & Tags, Brand Assets, Stock & AI Images, Usage Rights & Expiry (CSV export), Trash | Done |
| Every upload virus-scanned | ClamAV before any parser; infected and refused files deleted and marked (ADR 0010); integration test with the EICAR file | Done |
| Expired-rights media cannot be attached to new posts | Blocked when chosen in Compose and the Studio; Preflight blocker `media_unusable`; executor stops such a post | Done |
| Trash keeps items 30 days | Daily worker purge; integration test | Done |
| Brand Kits, 6 tabs; one default kit per workspace; colour pairs below WCAG AA flagged | Logos, Colours, Fonts, Voice & Tone, Do / Don't Rules, Templates; E2E: blue on white flagged "Fails · not for text" | Done |
| Video Studio, 7 tabs; cost in credits and XAF first; nothing renders over budget | Video Wizard, Script & Storyboard, Generate Scenes, Edit Timeline, Voice, Music & Captions, Brand & Compliance Check, Render & Export; cost shown before any job; the budget check is the one tested for AI images (spending over budget refused) | Done (sandbox scenes, §6) |
| Video: C2PA and AI label, consent required, compliance check before export | Studio integration renders a video with voice, music, captions and three presets, signed; compliance blockers tested | Done |
| Wizard E2E under 5 minutes, with axe | `apps/web/e2e/studio.spec.ts`: 15.3 s, axe at every step | Done |
| axe on every new screen | All 28 Studio, Media, Brand and Video screens: 0 serious or critical issues (two found and fixed, §4) | Done |
| EN/FR | 1,241 keys per language, parity test; French screen check in E2E | Done |

## 3. What works now (for a non-technical tester)

1. **Creative Studio › Start Wizard:** pick a goal ("Promote an offer", "Teach a quick tip", "Hire"...), narrow by unit and offer,
   choose where it will appear and the language, then pick one of the matching templates.
2. **Canvas Editor:** change the text (with character limits), the list items, the colour version, the size and the language; place
   a real photo (upload from the phone or pick from the Media Library) and record that consent is on file. It saves itself every
   5 seconds and when you leave; Undo and Redo go back 50 steps; Version history restores an earlier save.
3. **Doodle Tools:** draw, circle, point with arrows and add notes on top of a design.
4. **Brand Check:** every rule with Pass or Fail and what to fix; export stays closed until nothing blocks it.
5. **Export & Resize:** choose sizes, languages and quality (Standard, Lite, Ultra-lite, or a target size); see the file size, the
   download time at 1 Mbps and the data cost in XAF before exporting; download the files, also saved in the campaign's folder.
6. **Media Library:** drag in photos, videos, audio and PDFs; each is scanned before use; set alt text, rights holder, consent and the
   date rights end; folders and tags; a list of rights that are ending, with CSV export; Trash for 30 days.
7. **Brand Kits:** the Technology Division and every other internal workspace start with "DigiSol Brand Atlas v1.0"; client
   workspaces make their own. Colour pairs show their contrast and are flagged when not fit for text.
8. **Video Studio:** start from a template's approved copy, write or adjust the script, generate scene previews, arrange the
   timeline, add voice-over, music and captions, pass the compliance check and render in the chosen qualities. The cost is shown first.

Screens: `docs/verification/3.3-screens/` (52 images: the 28 new screens, the wizard steps, and the 16 publishing screens re-taken in the same run).
To try it locally, see the README: start SeaweedFS and ClamAV with `pnpm infra:up`, and set `MEDIA_ORIGINS`.

## 4. Security review

Reviewed: the upload path (presigned PUT, quarantine, scan, sniff, normalise), download links, the server renderer, design documents
and the doodle layer, the CSP change, tenant and workspace isolation on the 45 new routes, AI and video budgets, rights and consent
enforcement, the CSV export. The security checklist was followed by hand.
Found and fixed during 3.3:

| # | Finding | Severity | Fix | Proof |
|---|---|---|---|---|
| S1 | `unzipper` (inside the C2PA library's install script) had a Zip Slip advisory published after 3.2 (GHSA-2756-j7rr-9464) | High (supply chain; the script is disabled here) | Overridden to the patched 0.12.5 | `pnpm audit`: 0 known vulnerabilities |
| S2 | Exports, AI images, video jobs, campaign kits and uploads had only the general 600 requests a minute limit | Medium (cost and capacity) | Per-person limits: 60 heavy jobs and 300 uploads an hour, on top of the XAF budgets | Limiter unit tests; code review |
| S3 | A person who belongs to one workspace only (for example a Content Creator) could not load their workspace, so every screen refused them (present since 3.1) | High (availability) | Workspace list allowed with roles from any of the person's workspaces; the list stays filtered to their own; the browser sets the workspace before the first screen request | API test without a workspace header; E2E as a Content Creator |
| S4 | Opening Brand Check saved the design again and again (each save changed the version, which ran the check again) | Medium (integrity: risk of overwrite conflicts) | A save only happens when something changed | E2E asserts the version stays low and no 409 appears |
| S5 | Buttons named "Use TPL-…" while they read "Use template", and wide tables could not be scrolled with the keyboard | Medium (accessibility, WCAG 2.5.3 and 2.1.1) | Names now start with the visible words; table scroll areas take keyboard focus (all screens, not only 3.3) | axe on all 28 screens in E2E |

Controls confirmed: uploads are signed for an exact type and size; clamd sees the bytes before any parser and fails closed; SVG uploads
are turned into PNG; images lose their metadata; storage keys are per tenant and workspace; download links expire (10 minutes to 1 hour);
the server renderer is offline (every network request aborted); doodle notes are escaped and all doodle numbers validated; locked
template parts and unknown sizes are refused by the API, not only hidden in the screen; expired-rights and trashed media are refused
wherever they are chosen; AI images and videos carry signed Content Credentials; the CSP lists only the configured storage origins;
the one new md_system use (the daily trash purge, which reads ids across tenants and deletes each row under its own tenant) is registered in `docs/security/SYSTEM-ROLE-USES.md` and guarded by the register test; the rights CSV export prefixes cells that start with `= + - @`, so file names cannot carry spreadsheet formulas.

Residual risk: ClamAV signatures could not be updated from this build container; production must run `freshclam` on a schedule.

## 5. Decisions and deviations (Carl may change any of these)

- **Doodle layer on Konva (Carl's choice at gate 3.3, ADR 0009).** The editor draws doodles with Konva; the export writes the same
  geometry as SVG, so PDFs keep vector doodles. Saved designs did not change format. New **Select and move** tool: drag to move,
  handles to resize shapes and notes, arrow keys to nudge, Delete to remove. Pixel check in the browser test: **0 of 1,919** painted
  pixels differ between the Konva editor and the exported SVG for the same doodles.
- **The library lives in the code package**, versioned with the code; the `templates` table holds only templates a tenant makes.
- **Development storage is SeaweedFS** because MinIO no longer publishes community images; production stays Cloudflare R2 (ADR 0010).
- **Internal workspaces are seeded with the "DigiSol Brand Atlas v1.0" kit** (colours, fonts, voice rules from the Brand Atlas).
  The voice lines are a starting point for the Office of the CVO to adjust in Brand Kits.
- **Brand Check covers contrast and safe zones for Studio designs.** Uploaded photos used directly in Compose are not contrast-checked.
- **Free stock photo search is deferred to 3.5** (needs a provider key); the screen says so.

## 6. Limits of this verification (honest list)

1. **AI providers:** images and video scenes were generated by the built-in sandbox (cost, budget, labels and signing are real).
   The open models (FLUX, LTX, Wan) need an on-demand GPU, and the paid options (Seedance, ElevenLabs) need accounts and your
   go-ahead before any spend; they are listed but switched off.
2. **Voice-over:** tested with FFmpeg's built-in English voice. The self-hosted Kokoro/Piper service needs its GPU host; Hugging Face
   (voice downloads) is blocked from this container. French and Pidgin voice-over wait for that service.
3. **Real photos:** the tests use a generated test photo; DigiSol's real photos with consent are uploaded in the finished system.
4. **Browsers:** Chromium only; Firefox, WebKit and mobile join in 3.7. Load tests for rendering also in 3.7.
5. **Video quality floors** stay on SSIM; libvmaf and the recalibration on the first 20 real DigiSol videos remain open (library Phase 5).
6. **Next.js 16.5.x** security patch is expected on 15 December 2026; upgrade and re-run CI when it ships.

## 7. Next

Gate 3.3 approved by Carl on 12 December 2026 with the Konva change above, now done. Sub-phase 3.4 starts: Campaigns (including Boost & Paid Ads), Calendar & Scheduler, Approvals & Workflow,
Unified Inbox, Analytics, and the Campaign Pulse and Delivery Log screens deferred from 3.2.

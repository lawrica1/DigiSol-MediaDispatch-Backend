# ADR 0010 · Media storage, uploads and virus scanning

**Status:** accepted (sub-phase 3.3) · **Date:** 12 December 2026 · **Owner:** Office of the CVO

## Context

Media Library uploads come from phones on slow links (Cameroon median about 3 Mbps). Every file must be virus-scanned, and files
with expired usage rights must not reach new posts. Production storage is Cloudflare R2 (decided in Phase 2).

## Decision

- **Direct uploads with presigned links.** The API signs a PUT for an exact type and size into `quarantine/`; the browser uploads
  straight to storage, then calls `complete`. Large files never pass through the API.
- **Scan before anything parses the bytes.** The worker streams the object to clamd first; only a clean file is type-sniffed,
  normalised (orientation fixed, metadata removed, thumbnails made) and moved to `media/`. If clamd cannot be reached the asset stays pending and the job
  retries (fails closed). Infected or refused files are deleted from storage and marked, so nobody can attach them.
- **Development storage is SeaweedFS** (S3 API on :8333). MinIO no longer publishes community images; SeaweedFS is Apache-2.0
  and speaks the same API. Run it with `-volume.max=0 -master.volumeSizeLimitMB=256`.
- **Production is R2** over https, with a bucket CORS rule allowing `PUT` and `GET` from `PUBLIC_WEB_URL` only, and the storage
  origin listed in `MEDIA_ORIGINS` so the Content Security Policy lets the browser load and upload media.
- **Rights are enforced where media is chosen.** Expired-rights and trashed media cannot be attached to posts or designs; Preflight
  shows `media_unusable` and the publishing executor stops such a post. Trash keeps items 30 days (`TRASH_DAYS`), then a daily
  worker job deletes them.

## Consequences

- ClamAV signatures could not be updated from the build container; production must run `freshclam` on a schedule (deployment checklist, 3.7).
- The R2 CORS rule and `MEDIA_ORIGINS` are part of the deployment checklist.

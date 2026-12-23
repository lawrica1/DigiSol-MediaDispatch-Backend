# ADR 0014 · Production images on Ubuntu 24.04, Node 26.15 and the verification toolset

**Status:** accepted (sub-phase 3.7) · **Date:** 13 December 2026 · **Owner:** Office of the CVO

## Context

Sub-phase 3.7 scanned the four production images (migrate, api, web, worker) with Trivy. The images were built on
`node:26.14.0-trixie-slim` (Debian 13). The scan found fixable HIGH and CRITICAL issues in Debian's glibc, OpenSSL and
zstd packages, and 22 in the copy of `tar` bundled inside npm. The Debian package mirrors could not be reached from the
build host, so the Debian layer could not be patched there. Node.js also published its December 2026 security
release (26.15.0, 17 CVEs) during the sub-phase.

The DID already names Ubuntu 24.04 LTS as the production host, and the worker image already uses the Playwright
Ubuntu 24.04 ("noble") base for Chromium.

## Decision

- **One runtime base for api, web and migrate:** `ubuntu:24.04`, pinned by digest, with `apt-get upgrade` at build
  time and only `ca-certificates`, `libatomic1` and `libstdc++6` added.
- **Node.js comes from the official nodejs.org tarball**, version pinned (`NODE_VERSION=26.15.0`), checked against
  its published SHA-256 before it is unpacked, and checked again by running `node` at build time. npm, npx and
  corepack are removed from the runtime images: production never installs packages at run time, and removing npm
  removes its bundled `tar`.
- **The worker image** keeps the Playwright noble base, removes the NodeSource Node.js it ships with and installs the
  same pinned Node tarball, so all four images run the same Node build.
- **The build stage** still uses the official `node:26.15.0` image; it is not shipped.
- **Images run as user `node` (uid 1000)** as before.
- **`infra/prod/build-images.sh`** builds all four images in one step. It accepts a CA bundle and an apt mirror for
  build hosts behind a proxy.
- **Security scans are scripted** in `infra/scripts/security-scans.sh`: pnpm audit, gitleaks, Semgrep (local rule
  set), Trivy for the source tree and, optionally, inside each image with an SBOM. Findings and the reasons for each
  reviewed or excluded rule are kept in `docs/verification/3.7/SCAN-TRIAGE.md`.

## Consequences

- After the change, Trivy finds 0 fixable HIGH or CRITICAL issues in all four images.
- Patching Node means changing `NODE_VERSION` and its checksum in one place (runbook R10). Ubuntu security updates
  arrive with every rebuild because of `apt-get upgrade`; rebuild monthly even without code changes.
- Image sizes after the change: web 520 MB, api 920 MB, migrate 1.05 GB, worker 4.57 GB (Chromium and ffmpeg).
- There is no npm inside the runtime images; troubleshooting that needs a package is done in the build stage or a
  separate debug container, never on a live container.

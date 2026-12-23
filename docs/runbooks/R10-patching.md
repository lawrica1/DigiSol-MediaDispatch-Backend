# R10 Security patching

**Monthly**, and within the remediation times in `docs/security/SECURITY-INVENTORIES.md` (critical 7 days, high 30, medium 90) when an advisory applies:

1. Host: `apt update && apt full-upgrade -y`; reboot in a quiet hour if the kernel changed (`/var/run/reboot-required`).
2. Images: rebuild with R2. The Dockerfile pulls current Ubuntu security updates (`apt-get upgrade`) and the pinned Node.js release; base image digests are pinned, so update them deliberately: new digest in `infra/prod/Dockerfile`, `infra/prod/docker-compose.prod.yml`.
3. Dependencies: `pnpm audit --prod` and `infra/scripts/security-scans.sh` (Trivy, gitleaks, Semgrep). Fix by upgrading the package or, for a transitive one, an override in `pnpm-workspace.yaml`.
4. Node.js: follow nodejs.org security releases for the 26.x line. Change the version in `infra/prod/Dockerfile` (`NODE_IMAGE`, `NODE_VERSION`) and `.github/workflows/*.yml`.
5. Next.js: apply patch releases of the 16.5 line as they ship (a security patch was announced for 15 December 2026).
6. Never use Trivy 0.69.4 (compromised release). Scan tools are pinned by digest in `infra/scripts/security-scans.sh`.

Record each patch round in the task log with the scan results.

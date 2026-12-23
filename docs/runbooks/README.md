# MediaDispatch runbooks

Step-by-step procedures for running MediaDispatch in production. They match the files in `infra/prod/` and were
exercised in the 3.7 deployment rehearsal (`docs/verification/3.7/deploy-rehearsal.log`).

| Runbook | When |
|---|---|
| [R1 Host preparation and first deployment](R1-first-deployment.md) | Once, on a new server |
| [R2 Release and upgrade](R2-release.md) | Every new version |
| [R3 Rollback](R3-rollback.md) | A release misbehaves |
| [R4 Backups](R4-backups.md) | Set up once; checked weekly |
| [R5 Point-in-time restore](R5-restore.md) | Data loss or corruption |
| [R6 Incidents](R6-incidents.md) | Worker, Redis, database, platform or mail problems |
| [R7 Key and secret rotation](R7-key-rotation.md) | Yearly, or at once on suspicion |
| [R8 Lost sign-in factor](R8-lost-mfa.md) | A person cannot complete multi-factor sign-in |
| [R9 Scaling](R9-scaling.md) | Load grows |
| [R10 Security patching](R10-patching.md) | Monthly and on security advisories |

Conventions used in every runbook:

- The release lives in `/opt/mediadispatch` (the unzipped source of one version). Commands run in `/opt/mediadispatch/infra/prod` as root unless stated.
- `dc` means `docker compose -f docker-compose.prod.yml --env-file .env.prod --profile tunnel` (drop `--profile tunnel` if Cloudflare Tunnel is not used). Add `alias dc='docker compose -f docker-compose.prod.yml --env-file .env.prod --profile tunnel'` to root's shell profile.
- `.env.prod` holds every secret. It is mode 600, owned by root, never copied into a zip, an image, a ticket or a chat. A copy lives in the company password manager.
- Times are UTC in logs; the business works in Africa/Douala (UTC+1).

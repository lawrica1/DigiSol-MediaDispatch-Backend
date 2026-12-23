# R9 Scaling

Measured in 3.7 (`docs/verification/3.7/load.md`): the numbers there are the reference for one host. Watch these in Grafana and on the host:

| Signal | Action |
|---|---|
| Posts publish later than scheduled (Delivery Log "late" or queue length keeps growing) | More workers: set `WORKER_REPLICAS` in `.env.prod`, then `dc up -d --wait worker`. Each worker runs `PUBLISH_CONCURRENCY` jobs at once. Platform rate limits, not CPU, are usually the ceiling |
| API p95 above 300 ms, CPU above 70% | Raise `api` replicas in the compose file (`deploy.replicas`), `dc up -d --wait api` |
| Web pages slow | Raise `web` replicas the same way |
| Database CPU or connections high | Bigger server first. `md_app` is limited to 100 connections and `md_system` to 40; each API replica uses a pool (Prisma), so replicas x pool must stay below the limit |
| Disk above 75% | Grow the volume; check Loki retention (30 days) and Docker images (`docker image prune -a` removes images not in use) |
| Redis memory near its limit | Raise the Redis memory limit; it never evicts jobs (`noeviction`) |

Beyond one host: move PostgreSQL to a managed or dedicated server (keep TimescaleDB, set up pgBackRest there), put Redis on its own host, and add TLS on every link between hosts (ASVS V12.3.1/V12.3.3 become full requirements then).

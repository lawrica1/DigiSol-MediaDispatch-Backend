# R6 Incidents

Start every incident by writing down the time, what people see, and who is handling it. Grafana (Loki) holds the logs: `{service="worker"} |= "error"`.

## Workers stopped or crashing

Symptoms: posts stay "Scheduled" after their time; Delivery Log shows nothing new.

1. `dc ps worker` and `dc logs --since 15m worker | tail -100`.
2. Restart: `dc up -d --wait worker`. Publishing resumes. The database holds every job; Redis only holds the triggers, and the reconcile task (every minute) re-queues anything due whose trigger was lost. A job whose worker died during its platform call is released after 15 minutes (the lock time) and retried safely: the worker first looks on the platform for the post the earlier attempt may have made.
3. A post whose platform call had already gone out when the worker died is **held for a person to confirm** (X, Telegram, TikTok, WhatsApp cannot tell us safely). The post shows "We could not confirm whether this went out. Check the platform before retrying." (Delivery Log and the post's Schedule & Publish tab): check the platform, then confirm it as published or retry.
4. Out of memory (exit code 137): lower `PUBLISH_CONCURRENCY` or add memory (R9).

Tested in 3.7: the worker and then Redis were killed in the middle of a 2,000-post burst; every post was published once, none lost (`docs/verification/3.7/chaos.md`). The 10,000-post burst without failures is in `docs/verification/3.7/load.md`.

## Redis down

Symptoms: scheduling and publishing actions fail with an error; API and workers log Redis connection errors. (`/api/healthz` is liveness only and `/api/readyz` checks the database, so both can still answer.)

1. `dc ps redis`, `dc logs --since 15m redis`.
2. `dc up -d --wait redis`. Redis keeps an append-only file on its volume, so queued jobs survive a restart.
3. If the data file is corrupt: stop Redis, move the volume aside, start an empty Redis. Then the reconcile task re-creates due jobs from the database within a minute. Nothing scheduled is lost; the database is the source of truth.
4. Memory full (`OOM command not allowed`): Redis is set to `noeviction` on purpose, so it refuses new jobs instead of dropping old ones. Raise its memory limit or clear failed jobs older than 7 days.

## Database down or slow

1. `dc ps postgres`, `dc logs --since 15m postgres`. Disk full is the usual cause: `df -h`, then remove old images (`docker image prune`) or grow the disk.
2. Never delete files in the data directory by hand. If the database cannot start, use R5.

## A social platform is down or refusing posts

The app shows "Platform outage" in plain words and retries with back-off. Check the platform status page. Nothing to do on our side unless refusals are `auth` (the customer must reconnect the channel) or `validation` (Preflight rule needs an update: record the platform's new limit in Super Admin › Platform limits with its source).

## Email not arriving

Check `dc logs worker | grep -i mail`, the provider dashboard, and SPF/DKIM/DMARC. Sign-in links expire in 15 minutes; people can ask for a new one.

## Suspected security incident

1. Do not destroy evidence: no restarts or deletes before taking `docker compose logs > /root/incident-<date>.log` and an export of Security & Audit › Audit Log.
2. Revoke what may be exposed: R7 for keys; owners can sign everyone out by removing and re-inviting members; Super Admin can suspend an organisation.
3. Cameroon Law 2024/017 on personal data: the controller must notify the authority and affected people of a breach without undue delay. The legal contact decides on notification; the incident note records times and facts.

## Incident note template

Time found, time resolved (UTC), what people saw, cause, data affected, what was done, what will prevent it. File in `docs/tasks/TASK-LOG.md` or the incident folder.

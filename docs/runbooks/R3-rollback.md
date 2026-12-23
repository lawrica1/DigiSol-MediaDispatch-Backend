# R3 Rollback

**When:** a release causes errors that a quick fix cannot solve within 30 minutes.

## Application only (no data problem)

```
cd /opt/mediadispatch && mv /opt/mediadispatch /opt/mediadispatch-bad && mv /opt/mediadispatch-previous /opt/mediadispatch
cd /opt/mediadispatch/infra/prod && grep ^IMAGE_TAG .env.prod      # the previous tag
dc up -d --wait
```

The previous code runs against the newer schema. This is safe because releases only **add** columns and tables (R2, last paragraph). The migrate job of the old release sees no pending migrations and does nothing.

## Data damaged by the release

1. Stop writes: `dc stop worker api web`.
2. Note the time just before the release started (from `journalctl` or the R2 notes).
3. Follow R5 with that time as the target, then do the application rollback above.
4. Tell affected customers: posts scheduled after the restore point must be checked in Delivery Log.

Record every rollback in `docs/tasks/TASK-LOG.md` with the cause.

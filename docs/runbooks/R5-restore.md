# R5 Point-in-time restore

**When:** data was deleted or damaged, or the database volume is lost. **Proven:** the 3.7 drill (`infra/prod/rehearsal/rehearse.sh drill`) restored to a chosen second and restarted the app in 28 seconds on a 43 MB database. Larger databases take longer (estimate 1 minute per GB from R2).

**Decide the target time** (UTC, to the second) just before the damage, e.g. from the audit log or the incident report. Everything written after it is lost.

```
cd /opt/mediadispatch/infra/prod
dc exec -T postgres pgbackrest --stanza=md info          # confirm a backup older than the target exists
dc stop worker api web caddy                              # stop writes
dc stop postgres && dc rm -f postgres
docker volume rm prod_pgdata        # name = <compose project>_pgdata; check with: docker volume ls | grep pgdata
dc run --rm --no-deps -T --entrypoint bash postgres -c \
  "mkdir -p /home/postgres/pgdata/data && chmod 700 /home/postgres/pgdata/data && \
   pgbackrest --stanza=md --type=time '--target=2026-12-24 09:14:00+00' --target-action=promote restore"
dc up -d --wait postgres
dc up -d --wait
```

If the volume is not lost and you want to keep it for investigation, rename it instead of removing it: create a new volume and point the compose file at it for the restore.

**Check:**

- The rows you expected are back (and the damaging change is not), e.g. `dc exec -T postgres psql -U postgres -d mediadispatch -c "select count(*) from master_posts"`.
- The R1 step 7 checks pass.
- **Re-arm backups on the new timeline at once:** `systemctl start mediadispatch-backup@full.service`, then `pgbackrest check`.

**After:** posts that were scheduled between the target time and the restore must be reviewed (Delivery Log shows what really went out on each platform). Write an incident note (R6 template).

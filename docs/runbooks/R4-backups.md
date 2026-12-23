# R4 Backups

**What is backed up:**

| Data | How | Where | Kept |
|---|---|---|---|
| PostgreSQL (all business data, audit log) | pgBackRest: weekly full, daily differential, continuous WAL archive (every change, at most 5 minutes behind) | Backup R2 bucket, AES-256 encrypted with `BACKUP_CIPHER_PASS`, zstd compressed | 4 full backups (about 4 weeks) and 7 differentials; WAL as needed for point-in-time restore within that window |
| Media files | Stored in the media R2 bucket; enable R2 object versioning or a lifecycle copy to a second bucket | Cloudflare R2 | Per bucket policy (recommended 30 days of versions) |
| Settings (`.env.prod`) | Manual copy in the password manager after every change | Password manager | Always |
| Redis | Not backed up: it holds queues only. Lost jobs are re-created from the database by the scheduler sweep | – | – |

## Install the timers (once)

```
cp /opt/mediadispatch/infra/prod/systemd/mediadispatch-backup* /etc/systemd/system/
systemctl daemon-reload
systemctl enable --now mediadispatch-backup-full.timer mediadispatch-backup-diff.timer
systemctl list-timers 'mediadispatch-*'
systemctl start mediadispatch-backup@full.service      # first full backup now
journalctl -u mediadispatch-backup@full -n 20
```

Full: Sunday 02:00 UTC. Differential: Monday to Saturday 02:00 UTC. WAL archiving runs inside PostgreSQL all the time (`archive_command`).

## Weekly check (5 minutes)

```
cd /opt/mediadispatch/infra/prod
dc exec -T postgres pgbackrest --stanza=md info      # newest backup is less than 26 hours old
dc exec -T postgres pgbackrest --stanza=md check     # WAL archiving works
```

Add a Grafana alert on the log line `archive-push command end: aborted` from the postgres service.

## Quarterly

Run R5 on a scratch server and write the result (restore time, rows checked) in `docs/verification/`. The 3.7 drill restored to a chosen second in 28 seconds.

## The cipher pass

Without `BACKUP_CIPHER_PASS` the backups cannot be read. Keep it in the password manager **and** on paper in the company safe. It is never rotated in place: a new pass means a new stanza and a new full backup (R7).

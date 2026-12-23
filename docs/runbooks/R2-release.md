# R2 Release and upgrade

**Goal:** move production to a new version with no lost posts. **Downtime:** none for the web and API (two replicas each); scheduled posts wait in Redis while workers restart.

1. **Read the release notes** in `docs/tasks/TASK-LOG.md` and the Verification Report of the version. Note any migration marked "slow" or "breaking".
2. **Check the release passed CI** (`infra/scripts/ci-local.sh` 11/11 and `infra/scripts/security-scans.sh` exit 0). Do not deploy a build that failed a step.
3. **Backup first:** `systemctl start mediadispatch-backup@diff.service && journalctl -u mediadispatch-backup@diff -n 5` (ends with `check command end: completed successfully`).
4. **Unpack beside the current release**, keeping the settings:
   ```
   NEW=/opt/mediadispatch-<version>
   mkdir -p $NEW && unzip -q /root/DigiSol-MediaDispatch-<version>.zip -d /tmp/md && cp -a /tmp/md/md3/. $NEW && rm -rf /tmp/md
   cp -p /opt/mediadispatch/infra/prod/.env.prod $NEW/infra/prod/.env.prod
   diff <(grep -o '^[A-Z_0-9]*=' /opt/mediadispatch/infra/prod/.env.prod.example) <(grep -o '^[A-Z_0-9]*=' $NEW/infra/prod/.env.prod.example)
   ```
   Any new setting shown by `diff` must be added to `.env.prod` before going on.
5. **Build** the new images with a new tag: `cd $NEW && IMAGE_TAG=<version> infra/prod/build-images.sh`.
6. **Switch:** `ln -sfn` is not used; instead move folders so systemd timers keep working:
   ```
   mv /opt/mediadispatch /opt/mediadispatch-previous && mv $NEW /opt/mediadispatch
   cd /opt/mediadispatch/infra/prod && sed -i "s/^IMAGE_TAG=.*/IMAGE_TAG=<version>/" .env.prod
   dc up -d --wait       # runs migrate first; app services start only if it succeeds
   ```
   Compose replaces the containers one service at a time; with two replicas behind Caddy's health checks the site stays up.
7. **Check:** the R1 step 7 checks, plus `dc logs --since 10m worker | grep -ci error` is low and Delivery Log shows posts publishing.
8. **Keep** `/opt/mediadispatch-previous` and the previous images until the next release (needed for R3).

Migrations are forward-only in production. A migration that removes or renames columns is split across two releases (add, then remove) so that R3 stays possible.

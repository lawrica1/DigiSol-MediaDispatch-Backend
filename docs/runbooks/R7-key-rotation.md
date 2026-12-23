# R7 Key and secret rotation

Inventory of every key, where it lives and its lifetime: `docs/security/SECURITY-INVENTORIES.md`. Rotate yearly, when someone with access leaves, or at once on any suspicion. Every rotation is written in the task log (date, which key, who).

## MASTER_KEY (envelope encryption root)

The master key wraps each organisation's data key, authenticator app seeds and Super Admin platform credentials. Rotation re-wraps those values; the data keys themselves (and so every channel token) stay the same. Tool: `packages/db/dist/rotate-master-key.js` (tested in `packages/db/test/rotate.int.test.ts`).

1. Generate the new key: `openssl rand -base64 32`. Store it in the password manager next to the old one.
2. In `.env.prod`: set `MASTER_KEY=<new>` and `MASTER_KEY_PREVIOUS=<old>`. Restart: `dc up -d --wait api worker`. The app now writes with the new key and still reads the old one.
3. Backup: `systemctl start mediadispatch-backup@diff.service`.
4. Dry run, then the real run (one transaction; it reads every value back with the new key alone before committing):
   ```
   dc run --rm --no-deps migrate node dist/rotate-master-key.js --dry-run
   dc run --rm --no-deps migrate node dist/rotate-master-key.js
   ```
   Output shows counts only, e.g. `{ tenantKeys: 12, totpSeeds: 30, platformCredentials: 9, alreadyCurrent: 0 }`.
5. Remove `MASTER_KEY_PREVIOUS` from `.env.prod`, restart api and worker, sign in and open a channel to confirm.
6. Keep the old key in the password manager until the oldest backup taken before step 4 has expired (about 5 weeks), then delete it.

## JWT_SECRET (signs access tokens and CSRF tokens)

Change it and restart api and web. Access tokens (10 minutes) become invalid; people's browsers refresh them automatically with the refresh cookie, so nobody is signed out.

## Database role passwords

1. Generate new values for `MD_APP_DB_PASSWORD`, `MD_SYSTEM_DB_PASSWORD` and update the matching `DATABASE_URL`, `DATABASE_SYSTEM_URL`.
2. `dc up -d --wait` runs the migrate job, which sets the new passwords, then restarts the app with them.
3. `POSTGRES_PASSWORD` (owner): `dc exec -T postgres psql -U postgres -c "\password postgres"`, then update `.env.prod` (`POSTGRES_PASSWORD` and `DATABASE_MIGRATION_URL`).

## REDIS_PASSWORD

Update `REDIS_PASSWORD` and `REDIS_URL`, then `dc up -d --wait redis api worker`. Queued jobs are kept.

## Provider and platform credentials

- Social platform app secrets: Super Admin › Platform App Credentials (stored sealed with the master key). Rotate on the platform's developer site first, then paste the new value.
- Payment, SMS, AI, SEO keys and webhook keys: rotate at the provider, update `.env.prod`, restart api and worker. Payment webhooks: set the new webhook key at the provider at the same moment.
- R2 tokens: create a new token, update `.env.prod`, restart, then delete the old token in Cloudflare.
- Customer API keys and outgoing webhook secrets are rotated by customers in Security & Audit › API Keys and Settings › Webhooks.

## BACKUP_CIPHER_PASS

Cannot change for existing backups. To change: create a new stanza with the new pass (new `PGBACKREST_STANZA` and repo path), take a full backup, keep the old repository and pass until its backups expire.

## C2PA signing certificate

Before expiry: get the new certificate, replace `C2PA_CERT_PEM`/`C2PA_KEY_PEM`, restart the worker. Exports signed earlier stay valid.

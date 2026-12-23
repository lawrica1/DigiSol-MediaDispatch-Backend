# R1 Host preparation and first deployment

**Goal:** a new Ubuntu 24.04 LTS server running MediaDispatch behind Cloudflare, with backups armed.
**Time:** about 2 hours. **Needs:** root SSH, the release zip, the production settings listed in step 4.

## 1. Server

- Ubuntu Server 24.04 LTS, x86-64. Minimum 8 vCPU, 32 GB RAM, 200 GB SSD (database, media cache, logs). The worker renders with Chromium and FFmpeg; give it memory first.
- Set the time zone to UTC and keep the clock synchronised: `timedatectl set-timezone UTC && timedatectl set-ntp true && timedatectl status` (shows "System clock synchronized: yes").
- Updates: `apt update && apt full-upgrade -y && apt install -y unattended-upgrades && dpkg-reconfigure -plow unattended-upgrades`.
- SSH: keys only (`PasswordAuthentication no`, `PermitRootLogin prohibit-password` in `/etc/ssh/sshd_config.d/10-hardening.conf`), then `systemctl reload ssh`.

## 2. Firewall

With Cloudflare Tunnel the server needs **no inbound port** except SSH.

```
ufw default deny incoming
ufw default allow outgoing
ufw allow from <office-or-VPN-IP>/32 to any port 22 proto tcp
ufw enable
```

Recommended egress limits (ASVS V13.2.5): allow outbound 443 and 80 only, plus 587 for SMTP. A stricter host list is in `docs/security/SECURITY-INVENTORIES.md` (communications inventory).

## 3. Docker

Install Docker Engine and the compose plugin from Docker's apt repository (docs.docker.com/engine/install/ubuntu). Then:

```
systemctl enable --now docker
docker version && docker compose version
```

Log rotation is set per container in the compose file (json-file, 20 MB x 5). Logs are also shipped to Loki.

## 4. Release folder and settings

```
mkdir -p /opt/mediadispatch && cd /opt/mediadispatch
unzip /root/DigiSol-MediaDispatch-<version>.zip -d /tmp/md && cp -a /tmp/md/md3/. . && rm -rf /tmp/md
cd infra/prod && cp .env.prod.example .env.prod && chmod 600 .env.prod
```

Fill every `CHANGE` value in `.env.prod`. Generate secrets with `openssl rand -base64 32` (MASTER_KEY must be exactly that) and `openssl rand -hex 32` (passwords, JWT_SECRET). Values that come from outside:

| Setting | From |
|---|---|
| `PUBLIC_WEB_URL`, `PUBLIC_API_URL`, `WEBAUTHN_RP_ID` | The production domain (e.g. `https://app.digisolgroup.com`, RP ID `app.digisolgroup.com`) |
| `CLOUDFLARE_TUNNEL_TOKEN` | Cloudflare Zero Trust > Networks > Tunnels > create tunnel > public hostname → `http://caddy:80` |
| `ADMIN_ACCESS` and `CF_ACCESS_*` or `ADMIN_ALLOWED_CIDRS` | Decision pending with Carl: Cloudflare Access application for `/admin` (recommended) or an IP allowlist |
| `S3_*`, `MEDIA_PUBLIC_BASE_URL` | Cloudflare R2 bucket for media + API token (Object Read & Write on that bucket only) |
| `BACKUP_S3_*`, `BACKUP_CIPHER_PASS` | A **separate** R2 bucket for backups with its own token; cipher pass from `openssl rand -base64 48`, stored offline |
| `TURNSTILE_SECRET`, `NEXT_PUBLIC_TURNSTILE_SITE_KEY` | Cloudflare Turnstile widget for the domain |
| `SMTP_URL`, `MAIL_FROM` | The mail provider (SPF, DKIM, DMARC set on the domain) |
| `C2PA_CERT_PEM`, `C2PA_KEY_PEM` | Content Credentials signing certificate from a C2PA-trusted CA (the worker refuses production without it) |
| `CAMPAY_*`/`FAPSHI_*`, `AT_*`, `ANTHROPIC_API_KEY`, `DATAFORSEO_*` | Provider accounts (live modes). Production refuses sandbox modes |
| `SEED_SUPERADMIN_EMAIL`, `SEED_SUPERADMIN_PASSWORD` | The first Super Admin (change the password at first sign-in; register a security key) |

Never set `SEED_PASSWORD` in production (the deploy job refuses it).

## 5. Cloudflare edge

- SSL/TLS mode **Full (strict)** if Caddy terminates TLS, or tunnel only. Minimum TLS version **1.2**, TLS 1.3 **on**, cipher profile **Modern** (ASVS V12.1.1, V12.1.2).
- Always Use HTTPS on; HSTS is sent by Caddy.
- WAF managed rules on; rate limiting rule on `/api/auth/*` as an extra layer.

## 6. Build and start

```
IMAGE_TAG=$(date -u +%Y.%m.%d) ../../infra/prod/build-images.sh   # or load images built elsewhere
sed -i "s/^IMAGE_TAG=.*/IMAGE_TAG=$(date -u +%Y.%m.%d)/" .env.prod
dc up -d --wait postgres redis
dc exec -T postgres pgbackrest --stanza=md stanza-create
dc up -d --wait
dc logs migrate | tail -5        # ends with "Database ready: ..."
```

## 7. Check

Run the same checks as the rehearsal smoke test (`rehearsal/rehearse.sh` function `smoke`), adapted to the domain:

- `curl -fsS https://<domain>/api/healthz` returns `{"status":"ok"}` and `/api/readyz` returns `{"status":"ready","db":"ok"}`; `/en/login` and `/fr/login` load.
- `dc ps`: 2 api, 2 web, `WORKER_REPLICAS` workers, all healthy; postgres has no published port (`docker port` prints nothing).
- Sign in as the first Super Admin, set up the authenticator app and a security key, then open Super Admin.
- Grafana: `ssh -L 3001:127.0.0.1:3001 <server>` then http://localhost:3001 (admin / `GRAFANA_ADMIN_PASSWORD`); Explore › Loki › `{service="api"}` shows logs.

## 8. Backups

Do R4 now, before any real data arrives. Then run R5 once on a scratch server to prove the backups restore.

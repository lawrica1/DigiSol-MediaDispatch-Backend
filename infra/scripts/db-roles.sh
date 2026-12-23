#!/usr/bin/env bash
# Grants LOGIN and passwords to the application roles created NOLOGIN by migration 0002.
# Usage: DATABASE_MIGRATION_URL=... MD_APP_DB_PASSWORD=... MD_SYSTEM_DB_PASSWORD=... infra/scripts/db-roles.sh
set -euo pipefail
: "${DATABASE_MIGRATION_URL:?}" "${MD_APP_DB_PASSWORD:?}" "${MD_SYSTEM_DB_PASSWORD:?}"
psql "$DATABASE_MIGRATION_URL" -v ON_ERROR_STOP=1 -q \
  -v app_pw="$MD_APP_DB_PASSWORD" -v sys_pw="$MD_SYSTEM_DB_PASSWORD" <<'SQL'
ALTER ROLE md_app LOGIN PASSWORD :'app_pw' CONNECTION LIMIT 100;
ALTER ROLE md_system LOGIN PASSWORD :'sys_pw' CONNECTION LIMIT 40;
SQL
echo "md_app and md_system can now log in."

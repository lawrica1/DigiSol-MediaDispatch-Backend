#!/usr/bin/env bash
# Load test: 500 people browsing while 10,000 posts scheduled for the same minute are published (sandbox platforms).
# Needs the dev services (PostgreSQL + TimescaleDB, Redis, SeaweedFS), a build (`pnpm build`) and Docker for k6.
# Results go to infra/load/out/. Usage: infra/load/run-load.sh
set -euo pipefail
cd "$(dirname "$0")/../.."
ROOT=$PWD
OUT=$ROOT/infra/load/out
mkdir -p "$OUT"
K6_IMAGE=${K6_IMAGE:-grafana/k6@sha256:3d8e5c7f1d53ec59408c2ffbd9943602a0985ffcbd4a2430ec00f3ffca89796e}
POSTS=${LOAD_POSTS:-10000}
VUS=${LOAD_VUS:-500}

export LOAD_API=http://localhost:4200 LOAD_WEB=http://localhost:3200
COMMON=(
  NODE_ENV=test LOG_LEVEL=warn PORT=4200 PUBLIC_WEB_URL=$LOAD_WEB PUBLIC_API_URL=$LOAD_API CORS_ORIGINS=$LOAD_WEB
  DATABASE_URL=postgresql://md_app:apppass@localhost:5432/mediadispatch_load
  DATABASE_SYSTEM_URL=postgresql://md_system:syspass@localhost:5432/mediadispatch_load
  REDIS_URL=redis://localhost:6379/5 QUEUE_PREFIX=mdload
  MASTER_KEY=$(printf 'load-test-master-key-32-bytes!!!' | base64) JWT_SECRET=load-test-only-jwt-secret-0123456789abcdef0123
  COOKIE_SECURE=false TURNSTILE_ENABLED=false TURNSTILE_SECRET=unused SMTP_URL=smtp://localhost:1 WEBAUTHN_RP_ID=localhost
  CONNECTORS_MODE=sandbox MEDIA_PUBLIC_BASE_URL=$LOAD_WEB/demo-media/ API_INTERNAL_URL=$LOAD_API
  S3_ENDPOINT=http://localhost:8333 S3_BUCKET=md-load MEDIA_ORIGINS=http://localhost:8333
)

node infra/load/prepare-db.mjs
env "${COMMON[@]}" node apps/api/dist/server.js > "$OUT/api.log" 2>&1 &
API_PID=$!
# A second API process, as production runs two API containers.
env "${COMMON[@]}" PORT=4201 node apps/api/dist/server.js > "$OUT/api2.log" 2>&1 &
API2_PID=$!
export LOAD_APIS=$LOAD_API,http://localhost:4201
env "${COMMON[@]}" node apps/worker/dist/main.js > "$OUT/worker.log" 2>&1 &
WORKER_PID=$!
trap 'kill $API_PID $API2_PID $WORKER_PID 2>/dev/null || true' EXIT
for _ in $(seq 60); do curl -sf $LOAD_API/api/healthz >/dev/null && break; sleep 1; done
for _ in $(seq 60); do curl -sf http://localhost:4201/api/healthz >/dev/null && break; sleep 1; done

node infra/load/setup.mjs
# Every post is due at the same minute, far enough ahead for all of them to be created first.
SECS=$(( POSTS / ${LOAD_RATE:-60} + 120 ))
export LOAD_RUN_AT=$(date -u -d "+${SECS} seconds" +%Y-%m-%dT%H:%M:00.000Z)
echo "posts due at $LOAD_RUN_AT"
K6=(docker run --rm --network host -u "$(id -u)" -v "$ROOT/infra/load:/load" -w /load
    -e LOAD_API -e LOAD_APIS -e LOAD_RUN_AT -e LOAD_POSTS=$POSTS -e LOAD_VUS=$VUS -e LOAD_RATE -e K6_NO_USAGE_REPORT=true "$K6_IMAGE")
"${K6[@]}" run --summary-export out/schedule-summary.json schedule.js | tee "$OUT/schedule.txt"
# Start the 500 users so that they are at full strength when the posts fall due.
NOW=$(date -u +%s); DUE=$(date -u -d "$LOAD_RUN_AT" +%s); WAIT=$(( DUE - NOW - 45 ))
[ $WAIT -gt 0 ] && sleep $WAIT
"${K6[@]}" run --summary-export out/browse-summary.json browse.js > "$OUT/browse.txt" 2>&1 &
BROWSE=$!
node infra/load/verify.mjs | tee "$OUT/verify.txt"
VERIFY=${PIPESTATUS[0]}
wait $BROWSE; BROWSE_RC=$?
tail -n 40 "$OUT/browse.txt"
echo "verify exit $VERIFY, browse exit $BROWSE_RC"
exit $(( VERIFY || BROWSE_RC ))

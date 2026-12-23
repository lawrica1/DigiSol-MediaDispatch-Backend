#!/usr/bin/env bash
# Failure test: posts fall due together; mid-publish the worker is killed (SIGKILL) and later Redis is killed
# (SIGKILL, so it loses everything since its last save). Pass = no post lost and none recorded as published twice.
# Uses the same services and settings as run-load.sh. Redis here is the dev container md-redis (stopped and
# started by this script). Usage: infra/load/chaos.sh   (LOAD_POSTS defaults to 2000)
set -euo pipefail
cd "$(dirname "$0")/../.."
ROOT=$PWD
OUT=$ROOT/infra/load/out
mkdir -p "$OUT"
K6_IMAGE=${K6_IMAGE:-grafana/k6@sha256:3d8e5c7f1d53ec59408c2ffbd9943602a0985ffcbd4a2430ec00f3ffca89796e}
POSTS=${LOAD_POSTS:-2000}
REDIS_CONTAINER=${REDIS_CONTAINER:-md-redis}
log() { echo "$(date -u +%T)  $*" | tee -a "$OUT/chaos.log"; }
: > "$OUT/chaos.log"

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
start_worker() { env "${COMMON[@]}" node apps/worker/dist/main.js >> "$OUT/chaos-worker.log" 2>&1 & WORKER_PID=$!; }
psql_() { docker exec -i md-pg psql -U postgres -d mediadispatch_load -tAc "$1"; }
published() { psql_ "SELECT count(*) FROM post_versions v JOIN master_posts m ON m.id = v.master_post_id WHERE m.title LIKE 'Load %' AND v.status = 'published'"; }
wait_for() { while [ "$(published)" -lt "$1" ]; do sleep 1; done; }

node infra/load/prepare-db.mjs
: > "$OUT/chaos-worker.log"
env "${COMMON[@]}" node apps/api/dist/server.js > "$OUT/chaos-api.log" 2>&1 &
API_PID=$!
start_worker
trap 'kill $API_PID $WORKER_PID 2>/dev/null || true; docker start '"$REDIS_CONTAINER"' >/dev/null 2>&1 || true' EXIT
for _ in $(seq 60); do curl -sf $LOAD_API/api/healthz >/dev/null && break; sleep 1; done
node infra/load/setup.mjs
SECS=$(( POSTS / ${LOAD_RATE:-60} + 90 ))
export LOAD_RUN_AT=$(date -u -d "+${SECS} seconds" +%Y-%m-%dT%H:%M:00.000Z)
log "$POSTS posts due at $LOAD_RUN_AT"
docker run --rm --network host -u "$(id -u)" -v "$ROOT/infra/load:/load" -w /load -e LOAD_API -e LOAD_RUN_AT \
  -e LOAD_POSTS=$POSTS -e LOAD_RATE -e K6_NO_USAGE_REPORT=true "$K6_IMAGE" run --quiet schedule.js > "$OUT/chaos-schedule.txt" 2>&1
log "scheduled; waiting for publishing to start"

LOAD_VERIFY_MINUTES=${LOAD_VERIFY_MINUTES:-30} node infra/load/verify.mjs > "$OUT/chaos-verify.txt" 2>&1 &
VERIFY=$!

wait_for $(( POSTS / 4 ))
log "$(published) published: killing the worker (SIGKILL) in the middle of publishing"
kill -9 $WORKER_PID; sleep 10
log "$(published) published while no worker ran; starting a new worker"
start_worker

wait_for $(( POSTS * 6 / 10 ))
log "$(published) published: killing Redis (SIGKILL: queued jobs since its last save are lost)"
docker kill -s KILL "$REDIS_CONTAINER" >/dev/null; sleep 15
log "$(published) published while Redis was down; starting Redis"
docker start "$REDIS_CONTAINER" >/dev/null

set +e
wait $VERIFY; V=$?
set -e
tail -n 14 "$OUT/chaos-verify.txt" | tee -a "$OUT/chaos.log"
DUP=$(psql_ "SELECT count(*) FROM (SELECT e.post_version_id FROM post_events e JOIN master_posts m ON m.id = e.master_post_id
                WHERE m.title LIKE 'Load %' AND e.to_status = 'published' AND e.post_version_id IS NOT NULL
                GROUP BY e.post_version_id HAVING count(*) > 1) d")
# Each platform post id should belong to exactly one version (a second publish would create a second platform post).
EXT=$(psql_ "SELECT count(*) - count(DISTINCT v.external_id) FROM post_versions v JOIN master_posts m ON m.id = v.master_post_id
                WHERE m.title LIKE 'Load %' AND v.status = 'published'")
HELD=$(psql_ "SELECT count(*) FROM publish_jobs j JOIN post_versions v ON v.id = j.post_version_id JOIN master_posts m ON m.id = v.master_post_id
                WHERE m.title LIKE 'Load %' AND (j.last_error->>'ambiguous')::boolean IS TRUE")
log "versions recorded as published more than once: $DUP"
log "platform post ids shared by more than one version: $EXT"
log "jobs that went through the 'worker stopped during the attempt' path: $HELD"
log "worker restarts, Redis kill and recovery done; verify exit $V"
printf '{"posts":%s,"verifyExit":%s,"duplicates":%s,"sharedExternalIds":%s,"ambiguousJobs":%s}\n' "$POSTS" "$V" "$DUP" "$EXT" "$HELD" > "$OUT/chaos.json"
[ "$V" = 0 ] && [ "$DUP" = 0 ] && [ "$EXT" = 0 ]

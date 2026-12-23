#!/usr/bin/env bash
# Builds the three backend production images (the web image is built from DigiSol-MediaDispatch-Frontend) from this release folder and tags them $IMAGE_PREFIX-<target>:$IMAGE_TAG.
# Usage (repository root or infra/prod): IMAGE_TAG=2026.12.13 infra/prod/build-images.sh
# Optional: CA_BUNDLE=/path/ca.crt (intercepting proxy), UBUNTU_MIRROR=host, HTTPS_PROXY.
set -euo pipefail
cd "$(dirname "$0")/../.."
PREFIX=${IMAGE_PREFIX:-mediadispatch}
TAG=${IMAGE_TAG:?set IMAGE_TAG, for example the release date 2026.12.13}
ARGS=(--network host)
[ -n "${CA_BUNDLE:-}" ] && ARGS+=(--secret "id=ca,src=$CA_BUNDLE")
[ -n "${UBUNTU_MIRROR:-}" ] && ARGS+=(--build-arg "UBUNTU_MIRROR=$UBUNTU_MIRROR")
[ -n "${HTTPS_PROXY:-}" ] && ARGS+=(--build-arg "HTTPS_PROXY=$HTTPS_PROXY" --build-arg "https_proxy=$HTTPS_PROXY")
for t in migrate api worker; do
  echo "== $t $(date -u +%T)"
  DOCKER_BUILDKIT=1 docker build -f infra/prod/Dockerfile --target "$t" -t "$PREFIX-$t:$TAG" "${ARGS[@]}" .
done
echo "built $PREFIX-{migrate,api,worker}:$TAG"

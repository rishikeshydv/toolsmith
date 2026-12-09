#!/usr/bin/env bash
# M0-D2: a fresh clone runs `make install`, `make test` and `make dev`.
set -euo pipefail

repo="$(cd "$(dirname "$0")/.." && pwd)"
work="$(mktemp -d)"
dev_pid=""

cleanup() {
  # `make dev` runs in its own process group (see `set -m` below), so
  # signalling the negative pid stops it and its children only.
  if [ -n "$dev_pid" ]; then
    kill -- "-$dev_pid" 2>/dev/null || true
  fi
  rm -rf "$work"
}
trap cleanup EXIT

git clone --quiet "$repo" "$work/toolsmith"
cd "$work/toolsmith"

make install
make test

# `make dev` is long-running: it passes if the gateway answers /healthz.
set -m
GATEWAY_ADDR=":18080" make dev >"$work/dev.log" 2>&1 &
dev_pid=$!
set +m

for _ in $(seq 1 30); do
  if curl -fsS http://localhost:18080/healthz >/dev/null 2>&1; then
    echo "PASS: M0-D2"
    exit 0
  fi
  sleep 1
done

echo "FAIL: gateway did not answer /healthz; dev log follows"
cat "$work/dev.log"
exit 1

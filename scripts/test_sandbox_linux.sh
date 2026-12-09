#!/usr/bin/env bash
# Runs the sandbox worker's tests on Linux inside Docker, so the bubblewrap backend (the production one)
# is exercised, not the macOS dev backend. The container needs extra rights only so bubblewrap can create
# its namespaces (including a fresh /proc, which Docker masks by default); the code under test still runs inside bubblewrap.
# Usage: scripts/test_sandbox_linux.sh
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
export PATH="/Applications/Docker.app/Contents/Resources/bin:$PATH"
docker="${DOCKER:-/Applications/Docker.app/Contents/Resources/bin/docker}"
[ -x "$docker" ] || docker="$(command -v docker)"

"$docker" run --rm \
  --security-opt seccomp=unconfined --security-opt apparmor=unconfined --security-opt systempaths=unconfined --cap-add SYS_ADMIN \
  -v "$root/sandbox:/src:ro" \
  python:3.13-slim \
  bash -c '
    set -e
    apt-get update -qq >/dev/null
    apt-get install -y -qq bubblewrap >/dev/null
    pip install -q uv >/dev/null 2>&1
    cp -r /src /work
    cd /work
    rm -rf .venv
    export UV_PROJECT_ENVIRONMENT=/tmp/venv
    uv sync -q
    bwrap --version
    uv run python -c "from toolsmith_sandbox import isolation; print(\"backend:\", isolation.detect().name)" || true
    uv run pytest -q -ra
  '

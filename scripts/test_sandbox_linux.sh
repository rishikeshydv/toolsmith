#!/usr/bin/env bash
# Runs the sandbox worker's tests on Linux inside Docker, so the bubblewrap backend (the production one)
# is exercised, not the macOS dev backend. The container needs extra rights only so bubblewrap can create
# its namespaces (including a fresh /proc, which Docker masks by default); the code under test still runs
# inside bubblewrap, started by an ORDINARY user: the worker refuses to run tool code as root.
# Usage: scripts/test_sandbox_linux.sh
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
export PATH="/Applications/Docker.app/Contents/Resources/bin:$PATH"
docker="${DOCKER:-/Applications/Docker.app/Contents/Resources/bin/docker}"
[ -x "$docker" ] || docker="$(command -v docker)"

"$docker" run --rm --init \
  --security-opt seccomp=unconfined --security-opt apparmor=unconfined --security-opt systempaths=unconfined --cap-add SYS_ADMIN \
  -v "$root/sandbox:/src:ro" \
  -v "$root/scripts/linux-sandbox-inside.sh:/inside.sh:ro" \
  -v "$root/scripts/linux-sandbox-as-user.sh:/inside-as-user.sh:ro" \
  python:3.13-slim \
  bash /inside.sh

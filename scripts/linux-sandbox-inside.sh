#!/usr/bin/env bash
# Runs INSIDE the Linux container started by scripts/test_sandbox_linux.sh.
# As root it installs bubblewrap and uv and makes an ordinary user; the sandbox
# worker refuses to run tool code as root (tool code started by root is root to
# the kernel), so the tests themselves run as that ordinary user.
set -euo pipefail

apt-get update -qq >/dev/null
apt-get install -y -qq bubblewrap >/dev/null
pip install -q uv >/dev/null 2>&1
useradd -m -u 10001 tester
cp -r /src /work
rm -rf /work/.venv
chown -R tester /work
runuser -u tester -- bash /inside-as-user.sh

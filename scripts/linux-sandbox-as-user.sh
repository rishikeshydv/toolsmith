#!/usr/bin/env bash
# The second half of scripts/linux-sandbox-inside.sh: runs as the ordinary user "tester".
set -euo pipefail

export HOME=/home/tester UV_PROJECT_ENVIRONMENT=/tmp/venv-tester
cd /work
uv sync -q
bwrap --version
uv run python - <<'PY'
import os

from toolsmith_sandbox import isolation

print('backend:', isolation.detect().name, 'uid:', os.geteuid())
PY
uv run pytest -q -ra

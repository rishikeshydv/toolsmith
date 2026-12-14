#!/usr/bin/env bash
# M7: one run of the suggestion step against the real model (Haiku 5.5).
# Reads ANTHROPIC_API_KEY from app/.env (or ./.env) without printing it.
# Usage: scripts/test_M7_real_model.sh
set -euo pipefail

root="$(cd "$(dirname "$0")/.." && pwd)"
env_file=""
for candidate in "$root/app/.env" "$root/.env"; do
  if [ -f "$candidate" ]; then env_file="$candidate"; break; fi
done
if [ -z "$env_file" ]; then
  echo "no app/.env or .env with ANTHROPIC_API_KEY found" >&2
  exit 2
fi

set -a
# shellcheck disable=SC1090
. "$env_file"
set +a
if [ -z "${ANTHROPIC_API_KEY:-}" ]; then
  echo "ANTHROPIC_API_KEY is empty in $env_file" >&2
  exit 2
fi

cd "$root/app"
M7_REAL_MODEL=1 pnpm exec vitest run tests/m7-real-model.test.ts

#!/usr/bin/env bash
# M0-D1: OD-1 and OD-2 are decided and recorded with reasons.
set -euo pipefail

file="$(dirname "$0")/../docs/DECISIONS.md"
fail=0

# Each recorded decision is a bullet of the form "- **Decision** — reason".
for heading in "## OD-1" "## OD-2"; do
  section="$(awk -v h="$heading" 'index($0, h) == 1 {on=1; next} /^## /{on=0} on' "$file")"
  if [ -z "$section" ]; then
    echo "FAIL: '$heading' section missing or empty in docs/DECISIONS.md"
    fail=1
    continue
  fi
  if ! grep -q '^- \*\*.*\*\* — .\+' <<<"$section"; then
    echo "FAIL: '$heading' has no decision with a reason"
    fail=1
  fi
done

if grep -qi '^## Pending' "$file"; then
  echo "FAIL: docs/DECISIONS.md still has a Pending section"
  fail=1
fi

[ "$fail" -eq 0 ] && echo "PASS: M0-D1"
exit "$fail"

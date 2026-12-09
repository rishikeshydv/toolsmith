#!/usr/bin/env bash
# Walks M1-D1..D3 over real HTTP against a running app.
# Usage: scripts/test_M1_api_walkthrough.sh [base-url]   (default http://localhost:3000)
# Start the app first, for example `make dev`.
set -euo pipefail

base="${1:-http://localhost:3000}"
api="$base/api/v1"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
run_id="$(date +%s)$RANDOM"
fail=0

check() { # check <label> <expected> <actual>
  if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1 (expected $2, got $3)"; fail=1; fi
}
status() { curl -s -o /dev/null -w '%{http_code}' "$@"; }
field() { sed -n "s/.*\"$1\":\"\\([^\"]*\\)\".*/\\1/p" | head -1; }

signup() { # signup <jar> <name>
  curl -s -c "$1" -X POST "$base/api/auth/sign-up/email" \
    -H 'Content-Type: application/json' -H "Origin: $base" \
    -d "{\"name\":\"$2\",\"email\":\"$2-$run_id@example.com\",\"password\":\"correct-horse-battery\"}" >/dev/null
}

tool='{"name":"get_pet","description":"Fetch one pet by its id.","inputSchema":{"type":"object","properties":{"petId":{"type":"integer"}},"required":["petId"]},"executionType":"rest","authRef":null}'
json=(-H 'Content-Type: application/json')

signup "$tmp/a" alice
signup "$tmp/b" bob

# M1-D1: sign up, workspace, empty server; strangers see nothing
check "M1-D1 no session is refused" 401 "$(status "$api/workspaces")"
ws="$(curl -s -b "$tmp/a" -X POST "$api/workspaces" "${json[@]}" -d '{"name":"Acme"}' | field id)"
check "M1-D1 workspace created" 1 "$([ -n "$ws" ] && echo 1 || echo 0)"
server="$(curl -s -b "$tmp/a" -X POST "$api/workspaces/$ws/servers" "${json[@]}" -d '{"name":"Petstore"}' | field id)"
check "M1-D1 empty server created" 1 "$([ -n "$server" ] && echo 1 || echo 0)"
check "M1-D1 server starts with no tools" '[]' "$(curl -s -b "$tmp/a" "$api/servers/$server/tools")"
check "M1-D1 other user cannot read the server" 404 "$(status -b "$tmp/b" "$api/servers/$server")"
check "M1-D1 other user cannot list the workspace" 404 "$(status -b "$tmp/b" "$api/workspaces/$ws/servers")"

# M1-D2: create, read, update, list; each update is a new version
created="$(curl -s -b "$tmp/a" -X POST "$api/servers/$server/tools" "${json[@]}" -d "$tool")"
tid="$(echo "$created" | field id)"
check "M1-D2 tool created at v1" 1 "$(echo "$created" | sed -n 's/.*"version":\([0-9]*\).*/\1/p')"
edited="${tool/Fetch one pet/Fetch a pet}"
check "M1-D2 update creates v2" 2 "$(curl -s -b "$tmp/a" -X PUT "$api/tools/$tid" "${json[@]}" -d "$edited" | sed -n 's/.*"version":\([0-9]*\).*/\1/p')"
check "M1-D2 v1 is still readable" "Fetch one pet by its id." \
  "$(curl -s -b "$tmp/a" "$api/tools/$tid?version=1" | field description)"
check "M1-D2 history lists both" "2 1" \
  "$(curl -s -b "$tmp/a" "$api/tools/$tid/versions" | grep -o '"version":[0-9]*' | cut -d: -f2 | tr '\n' ' ' | sed 's/ $//')"
check "M1-D2 list shows one tool" 1 "$(curl -s -b "$tmp/a" "$api/servers/$server/tools" | grep -o '"name":"get_pet"' | wc -l | tr -d ' ')"

# M1-D3: invalid definitions are rejected, with nothing stored
reject() { # reject <label> <body> <expected status>
  check "M1-D3 $1" "$3" "$(status -b "$tmp/a" -X POST "$api/servers/$server/tools" "${json[@]}" -d "$2")"
}
reject "raw secret in authRef" "${tool/\"authRef\":null/\"authRef\":\"sk-live-123\"}" 400
reject "bad name" "${tool/get_pet/9 bad name}" 400
reject "empty description" "${tool/Fetch one pet by its id./ }" 400
reject "unknown execution type" "${tool/\"rest\"/\"cli\"}" 400
reject "input schema not an object" "${tool/\"type\":\"object\",\"properties\"/\"type\":\"string\",\"properties\"}" 400
reject "not JSON" "nope" 400
reject "duplicate name" "$tool" 409
check "M1-D3 nothing extra was stored" 1 "$(curl -s -b "$tmp/a" "$api/servers/$server/tools" | grep -o '"name":"get_pet"' | wc -l | tr -d ' ')"
check "M1-D3 bad update is rejected" 400 "$(status -b "$tmp/a" -X PUT "$api/tools/$tid" "${json[@]}" -d '{"name":""}')"
check "M1-D3 and makes no new version" 2 "$(curl -s -b "$tmp/a" "$api/tools/$tid" | sed -n 's/.*"version":\([0-9]*\).*/\1/p')"

[ "$fail" -eq 0 ] && echo "PASS: M1 API walkthrough"
exit "$fail"

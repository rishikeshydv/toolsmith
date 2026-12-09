#!/usr/bin/env bash
# Walks M2 over real HTTP: the app AND the Python importer service must be running.
# Usage: scripts/test_M2_import_walkthrough.sh [base-url]   (default http://localhost:3000)
# Start both first with `make dev`. Needs curl and jq.
# Set REPO_URL (a public GitHub repo) to also try a live repository import.
set -euo pipefail

base="${1:-http://localhost:3000}"
api="$base/api/v1"
root="$(cd "$(dirname "$0")/.." && pwd)"
tmp="$(mktemp -d)"
trap 'rm -rf "$tmp"' EXIT
run_id="$(date +%s)$RANDOM"
fail=0
json=(-H 'Content-Type: application/json')

check() { # check <label> <expected> <actual>
  if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1 (expected $2, got $3)"; fail=1; fi
}
status() { curl -s -o /dev/null -w '%{http_code}' "$@"; }

signup() {
  curl -s -c "$1" -X POST "$base/api/auth/sign-up/email" "${json[@]}" -H "Origin: $base" \
    -d "{\"name\":\"$2\",\"email\":\"$2-$run_id@example.com\",\"password\":\"correct-horse-battery\"}" >/dev/null
}
new_server() { # new_server <jar> -> prints server id
  local ws
  ws="$(curl -s -b "$1" -X POST "$api/workspaces" "${json[@]}" -d '{"name":"W"}' | jq -r .id)"
  curl -s -b "$1" -X POST "$api/workspaces/$ws/servers" "${json[@]}" -d '{"name":"S"}' | jq -r .id
}
count_tools() { curl -s -b "$1" "$api/servers/$2/tools" | jq 'length'; }
post() { # post <jar> <server> <kind> <json-body> -> prints "<status> <body>" on one line
  local out
  out="$(curl -s -w '\n%{http_code}' -b "$1" -X POST "$api/servers/$2/imports/$3" "${json[@]}" -d "$4")"
  echo "$(echo "$out" | tail -n1) $(echo "$out" | sed '$d')"
}
code() { echo "${1%% *}"; }
body() { echo "${1#* }"; }

signup "$tmp/a" alice
signup "$tmp/b" bob
srv="$(new_server "$tmp/a")"

# --- OpenAPI ---
spec="$(jq -Rs '{content: .}' "$root/fixtures/openapi/petstore.yaml")"
r="$(post "$tmp/a" "$srv" openapi "$spec")"
check "M2-D1 petstore import succeeds" 200 "$(code "$r")"
check "M2-D1 three operations became three tools" 3 "$(body "$r" | jq '.created | length')"
check "M2-D1 tools are really saved" 3 "$(count_tools "$tmp/a" "$srv")"
check "M2-D1 tools keep their upstream details" "get /pets" \
  "$(curl -s -b "$tmp/a" "$api/servers/$srv/tools" | jq -r '.[] | select(.definition.name=="listPets") | .definition.source | "\(.method) \(.path)"')"

r="$(post "$tmp/a" "$srv" openapi "$spec")"
check "M2-D4 re-import creates nothing" 0 "$(body "$r" | jq '.created | length')"
check "M2-D4 re-import lists each skip with a reason" 3 \
  "$(body "$r" | jq '[.skipped[] | select(.reason | length > 0)] | length')"

bad="$(jq -n '{content: "openapi: 3.0.0\npaths:\n  /a:\n   get: [unclosed\n"}')"
r="$(post "$tmp/a" "$srv" openapi "$bad")"
check "M2-D3 broken YAML is a 400" 400 "$(code "$r")"
check "M2-D3 it says where (line and column)" 1 \
  "$(body "$r" | jq '.error.issues[0].path | test("^line [0-9]+, column [0-9]+$") | if . then 1 else 0 end')"
r="$(post "$tmp/a" "$srv" openapi '{"content":"swagger: \"2.0\"\ninfo: {title: t, version: \"1\"}\npaths: {}\n"}')"
check "M2-D3 Swagger 2.0 is refused" 400 "$(code "$r")"
check "M2-D3 nothing extra was saved" 3 "$(count_tools "$tmp/a" "$srv")"

# A spec that is wrong inside must not be half-imported (found by the first verification).
srv_ref="$(new_server "$tmp/a")"
dangling="$(jq -n '{content: "openapi: 3.0.0\npaths:\n  /good:\n    get: {operationId: goodA, responses: {\"200\": {description: x}}}\n  /b:\n    post:\n      operationId: broken\n      requestBody:\n        content:\n          application/json:\n            schema: {$ref: \"#/components/schemas/DoesNotExist\"}\n      responses: {\"200\": {description: x}}\n"}')"
r="$(post "$tmp/a" "$srv_ref" openapi "$dangling")"
check "M2-D3 a \$ref that points at nothing is a 400" 400 "$(code "$r")"
check "M2-D3 it names the operation" "paths./b.post" "$(body "$r" | jq -r '.error.issues[0].path')"
check "M2-D3 the good operation was not saved either" 0 "$(count_tools "$tmp/a" "$srv_ref")"
r="$(post "$tmp/a" "$srv_ref" openapi '{"content":"{\"openapi\":\"3.0.0\",\"paths\":{\"/a\":{\"get\":{\"description\":\"bad \\u0000 here\",\"responses\":{}}}}}"}')"
check "M2-D3 a NUL character is a 400, not a 500" 400 "$(code "$r")"
r="$(post "$tmp/a" "$srv_ref" openapi '{"content":"openapi: 3.2.0\npaths:\n  /s:\n    get: {operationId: getS, responses: {\"200\": {description: x}}}\n    query: {operationId: queryS, responses: {\"200\": {description: x}}}\n"}')"
check "M2-D4 an OpenAPI 3.2 QUERY operation is listed as skipped" "QUERY /s" "$(body "$r" | jq -r '.skipped[0].item')"
r="$(curl -s -o /dev/null -w '%{http_code}' -b "$tmp/a" -X POST "$api/servers/$srv_ref/imports/openapi" -H 'Content-Type: text/plain' -d '{"content":"x"}')"
check "M2 a JSON body sent as text/plain is refused (415)" 415 "$r"

# --- Python files ---
srv2="$(new_server "$tmp/a")"
py_body() { # py_body <file>... -> JSON body with those fixtures
  local args=() f
  for f in "$@"; do args+=(--rawfile "f_$(basename "$f" .py)" "$root/fixtures/python/$f"); done
  jq -n "${args[@]}" '[$ARGS.named | to_entries[] | {path: (.key | sub("^f_"; "") + ".py"), content: .value}] | {files: .}'
}
r="$(post "$tmp/a" "$srv2" python "$(py_body text_utils.py scheduling.py inventory.py)")"
check "M2-D2 Python import succeeds" 200 "$(code "$r")"
check "M2-D2 every typed public function became a tool" 11 "$(body "$r" | jq '.created | length')"
check "M2-D4 every other function is listed with a reason" 6 \
  "$(body "$r" | jq '[.skipped[] | select(.reason | length > 0)] | length')"
check "M2-D2 tools saved with their source file" "text_utils.py" \
  "$(curl -s -b "$tmp/a" "$api/servers/$srv2/tools" | jq -r '.[] | select(.definition.name=="slugify") | .definition.source.file')"

srv3="$(new_server "$tmp/a")"
mixed="$(jq -n --rawfile good "$root/fixtures/python/inventory.py" \
  '{files: [{path: "good.py", content: $good}, {path: "bad.py", content: "def f(:\n"}]}')"
r="$(post "$tmp/a" "$srv3" python "$mixed")"
check "M2-D3 one bad file fails the whole upload" 400 "$(code "$r")"
check "M2-D3 it names the file, line and column" "bad.py:1:" \
  "$(body "$r" | jq -r '.error.issues[0].path' | cut -c1-9)"
check "M2-D3 the good file was not half-imported" 0 "$(count_tools "$tmp/a" "$srv3")"

nulpy="$(jq -n '{files: [{path: "n.py", content: "def f(x: int) -> int:\n  \"\"\"NUL \\u0000 here.\"\"\"\n  return x\n"}]}')"
r="$(post "$tmp/a" "$srv3" python "$nulpy")"
check "M2-D3 a NUL in a Python docstring is a 400 naming the file and line" "n.py:1:1" "$(body "$r" | jq -r '.error.issues[0].path')"
r="$(post "$tmp/a" "$srv3" python "$(jq -n '{files: [{path: "inf.py", content: "def f(x: float = 1e999) -> float:\n  return x\n"}]}')")"
check "M2-D3 an infinite float default no longer breaks the importer" 200 "$(code "$r")"
srv4="$(new_server "$tmp/a")"
r="$(post "$tmp/a" "$srv4" python "$(jq -n '{files: [{path: "m.py", content: "import sys\nmatch sys.platform:\n    case \"linux\":\n        def in_match(x: int) -> int:\n            return x\nclass A:\n    class B:\n        def deep(self) -> None:\n            pass\n"}]}')")"
check "M2-D4 functions in match blocks and nested-class methods are listed" 2 "$(body "$r" | jq '[.skipped[] | select(.item == "m.py::in_match" or .item == "m.py::A.B.deep")] | length')"

r="$(post "$tmp/a" "$srv2" python "$(jq -n '{files: [{path: "inventory.py", content: "def brand_new_tool(x: int) -> int:\n  return x\n"}]}')")"
check "M2-D3 changing an already-imported file is refused" 409 "$(code "$r")"

# --- Repo URLs ---
r="$(post "$tmp/a" "$srv3" python-repo '{"url":"https://evil.example.com/x/y"}')"
check "M2-D3 non-GitHub repo URL is refused" 400 "$(code "$r")"
r="$(post "$tmp/a" "$srv3" python-repo '{"url":"http://169.254.169.254/latest/meta-data"}')"
check "M2-D3 internal address is refused" 400 "$(code "$r")"
if [ -n "${REPO_URL:-}" ]; then
  r="$(post "$tmp/a" "$srv3" python-repo "{\"url\":\"$REPO_URL\"}")"
  echo "info repo import of $REPO_URL -> $(code "$r") created=$(body "$r" | jq '.created | length? // "n/a"') skipped=$(body "$r" | jq '.skipped | length? // "n/a"')"
fi

# --- Strangers ---
for kind in openapi python python-repo; do
  check "M2 stranger cannot import ($kind)" 404 "$(code "$(post "$tmp/b" "$srv" "$kind" '{"content":"x","files":[{"path":"a.py","content":"x=1"}],"url":"https://github.com/o/r"}')")"
done
check "M2 stranger did not change the server" 3 "$(count_tools "$tmp/a" "$srv")"

[ "$fail" -eq 0 ] && echo "PASS: M2 import walkthrough"
exit "$fail"

#!/usr/bin/env bash
# Walks M6 over real HTTP: exports a server (REST tools of every credential type, and Python tools), installs
# the exported project from scratch, runs it as an MCP server and repeats the playground calls against it.
# Starts its own app, importer, sandbox worker and test upstream API. No API key is needed.
# Usage: scripts/test_M6_walkthrough.sh [app-port] [upstream-port] [importer-port] [sandbox-port] [http-port]
#        (defaults 3560 4560 8561 8562 3563)
# Needs: node (22.12+), pnpm, npm, uv, curl, jq, openssl, unzip, and network access for `npm install`.
#
#   M6-D1  the exported project starts with its documented commands and behaves as the playground did
#          (same requests reach the upstream, same answers, errors reported the same way)
#   M6-D2  no exported file contains a credential (planted values, in raw, base64, URL-encoded and hex forms)
#   M6-D3  the score changes when a scored problem is introduced or fixed
#   M6-D4  every lost point names its checklist item, links to it and says how to fix it
set -uo pipefail

app_port="${1:-3560}"
up_port="${2:-4560}"
imp_port="${3:-8561}"
sbx_port="${4:-8562}"
http_port="${5:-3563}"
base="http://localhost:$app_port"
api="$base/api/v1"
upstream="http://127.0.0.1:$up_port"
root="$(cd "$(dirname "$0")/.." && pwd)"
tmp="$(mktemp -d)"
run_id="$(date +%s)$RANDOM"
fail=0
json=(-H 'Content-Type: application/json')
pids=()

cleanup() {
  for pid in "${pids[@]}"; do kill -- "-$pid" 2>/dev/null || kill "$pid" 2>/dev/null || true; done
  rm -rf "$tmp"
}
trap cleanup EXIT

check() { # check <label> <expected> <actual>
  if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1 (expected '$2', got '$3')"; fail=1; fi
}

# The exported Python tools need a Python 3.10 or newer; use the one the sandbox already has.
python_bin="$(uv --directory "$root/sandbox" run python -c 'import sys; print(sys.executable)')"

# --- start everything ---
set -m
node "$root/scripts/test-upstream.mjs" "$up_port" >"$tmp/upstream.log" 2>&1 &
pids+=($!)
uv --directory "$root/importer-python" run uvicorn toolsmith_importer.api:create_app --factory --port "$imp_port" >"$tmp/importer.log" 2>&1 &
pids+=($!)
SANDBOX_ALLOW_DEV_MACOS=1 uv --directory "$root/sandbox" run uvicorn toolsmith_sandbox.api:create_app --factory --port "$sbx_port" >"$tmp/sandbox.log" 2>&1 &
pids+=($!)
mkdir -p "$tmp/data"
PGLITE_DIR="$tmp/data/db" \
VAULT_MASTER_KEY="$(openssl rand -base64 32)" \
BETTER_AUTH_SECRET="$(openssl rand -base64 32)" \
ALLOW_PRIVATE_UPSTREAMS=1 \
BETTER_AUTH_URL="$base" \
IMPORTER_URL="http://127.0.0.1:$imp_port" \
SANDBOX_URL="http://127.0.0.1:$sbx_port" \
  pnpm --dir "$root/app" exec next dev --port "$app_port" >"$tmp/app.log" 2>&1 &
pids+=($!)
set +m

wait_for() { curl -s --retry "${3:-60}" --retry-connrefused --retry-delay 1 -o /dev/null "$1" || { echo "FAIL $2 did not start"; tail -20 "$tmp"/*.log; exit 1; }; }
wait_for "$base/sign-in" "the app" 90
wait_for "$upstream/__log" "the test upstream"
wait_for "http://127.0.0.1:$imp_port/healthz" "the importer"
wait_for "http://127.0.0.1:$sbx_port/healthz" "the sandbox worker"

# --- helpers ---
call() { # call <jar> <METHOD> <url> [json-body] -> prints "<status> <body>"
  local out
  if [ $# -ge 4 ]; then
    out="$(curl -s -w '\n%{http_code}' -b "$1" -X "$2" "$3" "${json[@]}" -d "$4")"
  else
    out="$(curl -s -w '\n%{http_code}' -b "$1" -X "$2" "$3")"
  fi
  echo "$(echo "$out" | tail -n1) $(echo "$out" | sed '$d')"
}
code() { echo "${1%% *}"; }
body() { echo "${1#* }"; }
upstream_log() { curl -s "$upstream/__log"; }

curl -s -c "$tmp/a" -X POST "$base/api/auth/sign-up/email" "${json[@]}" -H "Origin: $base" \
  -d "{\"name\":\"alice\",\"email\":\"alice-$run_id@example.com\",\"password\":\"correct-horse-battery\"}" >/dev/null
ws="$(body "$(call "$tmp/a" POST "$api/workspaces" '{"name":"W"}')" | jq -r .id)"
srv="$(body "$(call "$tmp/a" POST "$api/workspaces/$ws/servers" '{"name":"Export Me"}')" | jq -r .id)"

# =============================== set up tools (REST of every credential type, and Python) ===============================
# These are the planted secrets: the test upstream accepts exactly these values.
BEARER=bearer-token-12345; HEADER=header-key-12345; QUERY=query-key-12345; BASIC_USER=tester; BASIC_PASS=basic-pass-12345
call "$tmp/a" POST "$api/workspaces/$ws/secrets" "{\"name\":\"api-bearer\",\"secret\":{\"type\":\"bearer\",\"token\":\"$BEARER\"}}" >/dev/null
call "$tmp/a" POST "$api/workspaces/$ws/secrets" "{\"name\":\"api-header\",\"secret\":{\"type\":\"apiKey\",\"name\":\"X-Api-Key\",\"in\":\"header\",\"value\":\"$HEADER\"}}" >/dev/null
call "$tmp/a" POST "$api/workspaces/$ws/secrets" "{\"name\":\"api-query\",\"secret\":{\"type\":\"apiKey\",\"name\":\"api_key\",\"in\":\"query\",\"value\":\"$QUERY\"}}" >/dev/null
call "$tmp/a" POST "$api/workspaces/$ws/secrets" "{\"name\":\"api-basic\",\"secret\":{\"type\":\"basic\",\"username\":\"$BASIC_USER\",\"password\":\"$BASIC_PASS\"}}" >/dev/null

rest_tool() { # rest_tool <name> <method> <path> <authRef> [extra jq filter]
  jq -n --arg name "$1" --arg method "$2" --arg path "$3" --arg auth "$4" --arg base "$upstream" '{
    name: $name,
    description: ("Calls " + $path + " on the test upstream API and returns its answer to the caller."),
    inputSchema: {type: "object", properties: {}},
    executionType: "rest",
    authRef: (if $auth == "" then null else $auth end),
    source: {kind: "rest", method: $method, path: $path, serverUrl: $base, parameters: [], bodyProperty: null, bodyContentType: null}
  }' | jq "${5:-.}"
}
new_tool() { body "$(call "$tmp/a" POST "$api/servers/$srv/tools" "$1")" | jq -r .id; }
item_filter='.inputSchema = {type:"object", properties:{id:{type:"string", maxLength:64, description:"The item id."}}, required:["id"]} | .source.parameters = [{name:"id", in:"path"}]'
make_filter='.inputSchema = {type:"object", properties:{body:{type:"object", description:"The item to create."}}, required:["body"]} | .source.bodyProperty = "body" | .source.bodyContentType = "application/json"'
t_header="$(new_tool "$(rest_tool check_header get /key-header secret:api-header)")"
t_query="$(new_tool "$(rest_tool check_query get /key-query secret:api-query)")"
t_bearer="$(new_tool "$(rest_tool check_bearer get /bearer secret:api-bearer)")"
t_basic="$(new_tool "$(rest_tool check_basic get /basic secret:api-basic)")"
t_item="$(new_tool "$(rest_tool get_item get '/items/{id}' '' "$item_filter")")"
t_make="$(new_tool "$(rest_tool create_item post /items '' "$make_filter")")"

cat >"$tmp/tools.py" <<'PY'
"""Test tools."""


def add(a: int, b: int) -> dict:
    """Add two numbers and return the sum."""
    return {"sum": a + b}


def shout(text: str) -> str:
    """Return the text in capitals."""
    return text.upper()


def explode() -> int:
    """Always raises."""
    raise ValueError("this tool always fails")
PY
imp="$(call "$tmp/a" POST "$api/servers/$srv/imports/python" "$(jq -n --rawfile c "$tmp/tools.py" '{files: [{path: "tools.py", content: $c}]}')")"
check "setup: three Python tools imported" 3 "$(body "$imp" | jq '.created | length')"
tid() { call "$tmp/a" GET "$api/servers/$srv/tools" | sed 's/^[0-9]* //' | jq -r --arg n "$1" '.[] | select(.definition.name == $n) | .id'; }
t_add="$(tid add)"; t_shout="$(tid shout)"; t_boom="$(tid explode)"

# =============================== M6-T1: export, install, run ===============================
curl -s -b "$tmp/a" -o "$tmp/export.zip" -D "$tmp/export.headers" "$api/servers/$srv/export"
check "M6-D1 the export downloads as a zip named after the server" 1 "$(grep -ci 'content-disposition: attachment; filename="export-me.zip"' "$tmp/export.headers")"
mkdir -p "$tmp/out" && unzip -q "$tmp/export.zip" -d "$tmp/out"
proj="$tmp/out/export-me"
check "M6-D1 the project has its documented files" "yes" "$([ -f "$proj/server.js" ] && [ -f "$proj/package.json" ] && [ -f "$proj/tools.json" ] && [ -f "$proj/README.md" ] && [ -f "$proj/.env.example" ] && [ -f "$proj/Dockerfile" ] && [ -f "$proj/python/tools.py" ] && echo yes || echo no)"

# =============================== M6-D2: no credential in any exported file ===============================
leaks=0
for secret in "$BEARER" "$HEADER" "$QUERY" "$BASIC_PASS" "$BASIC_USER:$BASIC_PASS"; do
  for form in "$secret" "$(printf '%s' "$secret" | base64)" "$(printf '%s' "$secret" | xxd -p | tr -d '\n')"; do
    grep -rqF -- "$form" "$proj" && { echo "     found '$form' in the project"; leaks=1; }
    LC_ALL=C grep -qaF -- "$form" "$tmp/export.zip" && { echo "     found '$form' in the zip bytes"; leaks=1; }
  done
done
check "M6-D2 no planted credential is in any exported file or in the zip (raw, base64 or hex)" 0 "$leaks"
check "M6-D2 the project lists the variables to fill in" 5 "$(grep -c '^TS_SECRET_' "$proj/.env.example")"
check "M6-D2 the .env file is git- and docker-ignored" 2 "$(grep -c '^.env$' "$proj/.gitignore" "$proj/.dockerignore" | awk -F: '{s+=$2} END {print s}')"

echo "     installing the exported project (npm install)..."
(cd "$proj" && npm install --no-audit --no-fund >"$tmp/npm.log" 2>&1)
check "M6-D1 'npm install' succeeds on the exported project" 0 "$?"
cp "$proj/.env.example" "$proj/.env"
sed -i.bak \
  -e "s|^TS_SECRET_API_BEARER_TOKEN=.*|TS_SECRET_API_BEARER_TOKEN=$BEARER|" \
  -e "s|^TS_SECRET_API_HEADER_VALUE=.*|TS_SECRET_API_HEADER_VALUE=$HEADER|" \
  -e "s|^TS_SECRET_API_QUERY_VALUE=.*|TS_SECRET_API_QUERY_VALUE=$QUERY|" \
  -e "s|^TS_SECRET_API_BASIC_USERNAME=.*|TS_SECRET_API_BASIC_USERNAME=$BASIC_USER|" \
  -e "s|^TS_SECRET_API_BASIC_PASSWORD=.*|TS_SECRET_API_BASIC_PASSWORD=$BASIC_PASS|" \
  "$proj/.env"
export PYTHON="$python_bin"
mc() { node "$root/scripts/mcp-stdio-client.mjs" "$proj" "$@"; }

expected_tools="$(call "$tmp/a" GET "$api/servers/$srv/tools" | sed 's/^[0-9]* //' | jq -r '.[].definition.name' | sort)"
check "M6-D1 the exported server lists exactly the playground's tools over MCP" "$expected_tools" "$(mc list)"

# --- the same calls against the playground and against the export: same requests, same answers ---
playground() { call "$tmp/a" POST "$api/tools/$1/call" "$2"; }
compare_rest() { # compare_rest <label> <tool name> <tool id> <json arguments>
  local before after pg ex pg_log ex_log
  before="$(upstream_log | jq length)"
  pg="$(playground "$3" "{\"arguments\":$4}")"
  after="$(upstream_log | jq length)"
  ex="$(mc call "$2" "$4" 2>&1)"; ex_status=$?
  local ex_after; ex_after="$(upstream_log | jq length)"
  pg_log="$(upstream_log | jq -c --argjson a "$before" --argjson b "$after" '.[$a:$b] | map(.method + " " + .url + " " + (.authorization // "-"))')"
  ex_log="$(upstream_log | jq -c --argjson a "$after" --argjson b "$ex_after" '.[$a:$b] | map(.method + " " + .url + " " + (.authorization // "-"))')"
  check "M6-D1 $1: the same request reaches the upstream" "$pg_log" "$ex_log"
  check "M6-D1 $1: the same status" "$(body "$pg" | jq -r '"HTTP " + (.status | tostring)')" "$(echo "$ex" | head -1)"
  check "M6-D1 $1: the same body" "$(body "$pg" | jq -r .body)" "$(echo "$ex" | tail -n +2)"
}
compare_rest "bearer credential" check_bearer "$t_bearer" '{}'
compare_rest "api key in a header" check_header "$t_header" '{}'
compare_rest "api key in the query" check_query "$t_query" '{}'
compare_rest "basic credential" check_basic "$t_basic" '{}'
compare_rest "path input" get_item "$t_item" '{"id":"a b/42"}'
compare_rest "JSON body" create_item "$t_make" '{"body":{"name":"gizmo","count":3}}'

pg="$(playground "$t_add" '{"arguments":{"a":5,"b":7}}')"
check "M6-D1 a Python tool gives the same answer" "$(body "$pg" | jq -r .body)" "$(mc call add '{"a":5,"b":7}')"
pg="$(playground "$t_shout" '{"arguments":{"text":"quiet please"}}')"
check "M6-D1 a second Python tool gives the same answer" "$(body "$pg" | jq -r .body)" "$(mc call shout '{"text":"quiet please"}')"
pg="$(playground "$t_boom" '{"arguments":{}}')"
ex="$(mc call explode '{}')"; ex_status=$?
check "M6-D1 a Python tool that raises gives the same error text" "$(body "$pg" | jq -r .body)" "$ex"
check "M6-D1 and the export reports it as an error" 1 "$ex_status"
pg="$(playground "$t_add" '{"arguments":{"a":"x"}}')"
check "M6-D1 bad arguments are refused by the playground (400)" 400 "$(code "$pg")"
mc call add '{"a":"x"}' >/dev/null 2>&1; check "M6-D1 and by the export (reported as an error)" 1 "$?"
before="$(upstream_log | jq length)"
mc call get_item '{}' >/dev/null 2>&1; check "M6-D1 a missing required input is an error in the export" 1 "$?"
check "M6-D1 and nothing reached the upstream" "$before" "$(upstream_log | jq length)"
mc call nope '{}' >/dev/null 2>&1; check "M6-D1 an unknown tool is an error" 1 "$?"

# A missing credential is a clear error that names the variable, not a crash and not an unauthenticated call.
before="$(upstream_log | jq length)"
out="$(env -u TS_SECRET_API_BEARER_TOKEN TS_SECRET_API_BEARER_TOKEN= node "$root/scripts/mcp-stdio-client.mjs" "$proj" call check_bearer '{}' 2>&1)"; st=$?
check "M6-D1 a credential that is not set is an error that names the variable" 1 "$([ "$st" = 1 ] && echo "$out" | grep -c 'TS_SECRET_API_BEARER_TOKEN')"
check "M6-D1 and no request was made without it" "$before" "$(upstream_log | jq length)"

# --- serving over HTTP ---
(cd "$proj" && MCP_AUTH_TOKEN= node server.js --http >"$tmp/nohttp.log" 2>&1); check "M6-D1 HTTP mode refuses to start without MCP_AUTH_TOKEN" 1 "$?"
http_token="$(openssl rand -hex 24)"
(cd "$proj" && MCP_AUTH_TOKEN="$http_token" PORT="$http_port" exec node server.js --http >"$tmp/http.log" 2>&1) &
http_pid=$!; pids+=($http_pid)
wait_for_http=0; for _ in $(seq 1 30); do curl -s -o /dev/null "http://127.0.0.1:$http_port/mcp" && break; sleep 0.5; done
rpc='{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
hdr=(-H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream')
check "M6-D1 HTTP mode refuses a request with no token (401)" 401 "$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$http_port/mcp" "${hdr[@]}" -d "$rpc")"
check "M6-D1 HTTP mode refuses a wrong token (401)" 401 "$(curl -s -o /dev/null -w '%{http_code}' -X POST "http://127.0.0.1:$http_port/mcp" "${hdr[@]}" -H 'Authorization: Bearer wrong' -d "$rpc")"
check "M6-D1 HTTP mode lists the tools with the token" "$(echo "$expected_tools" | wc -l | tr -d ' ')" "$(curl -s -X POST "http://127.0.0.1:$http_port/mcp" "${hdr[@]}" -H "Authorization: Bearer $http_token" -d "$rpc" | jq '.result.tools | length')"
kill "$http_pid" 2>/dev/null

# =============================== M6-D3 / M6-D4: the security score ===============================
score() { body "$(call "$tmp/a" GET "$api/servers/$srv/security-score")"; }
s0="$(score)"
check "M6-D3 the score exists and is a number from 0 to 100" 1 "$(echo "$s0" | jq '(.score >= 0 and .score <= 100)' | grep -c true)"
check "M6-D3 the grade is one of A-F" 1 "$(echo "$s0" | jq -r .grade | grep -cE '^[A-F]$')"

# Problem 1: an input that looks like a credential (and is unconstrained), on a plain-http tool.
bad="$(rest_tool risky_tool post /items '' '.inputSchema = {type:"object", properties:{password:{type:"string"}, path:{type:"string"}}} | .source.bodyProperty = null | .source.serverUrl = "http://api.example.com"')"
t_bad="$(new_tool "$bad")"
s1="$(score)"
check "M6-D3 adding a risky tool lowers the score" 1 "$(jq -n --argjson a "$s0" --argjson b "$s1" '$b.score < $a.score' | grep -c true)"
for check_id in input-validation sensitive-data-identification tool-behavior-constraints external-service-authentication; do
  check "M6-D3 the new finding for $check_id is reported on risky_tool" 1 "$(echo "$s1" | jq --arg c "$check_id" '[.findings[] | select(.checkId == $c and (.where // "" | startswith("risky_tool")))] | length > 0' | grep -c true)"
done
check "M6-D4 every finding names its checklist item" 0 "$(echo "$s1" | jq '[.findings[] | select((.item | length) < 3)] | length')"
check "M6-D4 every finding links to the checklist section" 0 "$(echo "$s1" | jq '[.findings[] | select(.url | test("^https://github.com/slowmist/MCP-Security-Checklist#[a-z-]+$") | not)] | length')"
check "M6-D4 every finding says how to fix it" 0 "$(echo "$s1" | jq '[.findings[] | select((.fix | length) < 10)] | length')"
check "M6-D4 the lost points add up to the lost score (within 1)" 1 "$(echo "$s1" | jq '((100 - .score) - ([.findings[].points] | add)) | fabs < 1' | grep -c true)"

# Fix it: remove the risky tool; the score returns to what it was.
call "$tmp/a" DELETE "$api/tools/$t_bad" >/dev/null
s2="$(score)"
check "M6-D3 removing the risky tool restores the score" "$(echo "$s0" | jq .score)" "$(echo "$s2" | jq .score)"

# Problem 2: fix one finding at a time and watch the score rise.
t_bad="$(new_tool "$(rest_tool risky_tool post /items '' '.inputSchema = {type:"object", properties:{note:{type:"string"}}} | .source.bodyProperty = null')")"
low="$(score | jq .score)"
fixed_def="$(call "$tmp/a" GET "$api/tools/$t_bad" | sed 's/^[0-9]* //' | jq '.definition | .inputSchema.properties.note.maxLength = 200')"
call "$tmp/a" PUT "$api/tools/$t_bad" "$fixed_def" >/dev/null
high="$(score | jq .score)"
check "M6-D3 limiting an input (fixing one finding) raises the score" 1 "$(jq -n --argjson l "$low" --argjson h "$high" '$h > $l' | grep -c true)"

if [ "$fail" = 0 ]; then echo "PASS: M6 walkthrough"; else echo "FAILED"; tail -5 "$tmp/app.log"; fi
exit "$fail"

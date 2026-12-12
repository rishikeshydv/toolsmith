#!/usr/bin/env bash
# Walks M4 over real HTTP with the REAL sandbox worker. Starts its own app, importer, sandbox worker,
# test upstream API and a stand-in for the model API, so nothing else needs to run and no API key is needed.
# Usage: scripts/test_M4_walkthrough.sh [app-port] [upstream-port] [fake-model-port] [importer-port] [sandbox-port]
#        (defaults 3450 4450 4451 8451 8452)
# Needs: node, pnpm, uv, curl, jq, openssl. Run `make install` first.
#
#   M4-D1  every tool on a server can be called directly (REST of each auth type, and Python)
#   M4-D2  Try Chat works with each of the two models (against the stand-in; a real run needs ANTHROPIC_API_KEY)
#   M4-D3  every tool call in a chat is in the trace with inputs, upstream request and response, and the
#          trace matches what the upstream API itself recorded
#   M4-D4  a hostile Python tool cannot read files, reach the network or see the environment
set -uo pipefail

app_port="${1:-3450}"
up_port="${2:-4450}"
model_port="${3:-4451}"
imp_port="${4:-8451}"
sbx_port="${5:-8452}"
base="http://localhost:$app_port"
api="$base/api/v1"
upstream="http://127.0.0.1:$up_port"
root="$(cd "$(dirname "$0")/.." && pwd)"
tmp="$(mktemp -d)"
run_id="$(date +%s)$RANDOM"
fail=0
json=(-H 'Content-Type: application/json')
pids=()
run_ids=""

cleanup() {
  for pid in "${pids[@]}"; do kill -- "-$pid" 2>/dev/null || kill "$pid" 2>/dev/null || true; done
  rm -rf "$tmp"
}
trap cleanup EXIT

check() { # check <label> <expected> <actual>
  if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1 (expected '$2', got '$3')"; fail=1; fi
}

# --- start everything ---
set -m
node "$root/scripts/test-upstream.mjs" "$up_port" >"$tmp/upstream.log" 2>&1 &
pids+=($!)
node "$root/scripts/fake-anthropic.mjs" "$model_port" >"$tmp/model.log" 2>&1 &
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
ANTHROPIC_API_KEY="fake-key-for-the-stand-in" \
ANTHROPIC_BASE_URL="http://127.0.0.1:$model_port" \
  pnpm --dir "$root/app" exec next dev --port "$app_port" >"$tmp/app.log" 2>&1 &
pids+=($!)
set +m

wait_for() { curl -s --retry "${3:-60}" --retry-connrefused --retry-delay 1 -o /dev/null "$1" || { echo "FAIL $2 did not start"; tail -20 "$tmp"/*.log; exit 1; }; }
wait_for "$base/sign-in" "the app" 90
wait_for "$upstream/__log" "the test upstream"
wait_for "http://127.0.0.1:$imp_port/healthz" "the importer"
wait_for "http://127.0.0.1:$sbx_port/healthz" "the sandbox worker"

# --- helpers ---
: >"$tmp/responses.log"
call() { # call <jar> <METHOD> <url> [json-body] -> prints "<status> <body>"
  local out
  if [ $# -ge 4 ]; then
    out="$(curl -s -w '\n%{http_code}' -b "$1" -X "$2" "$3" "${json[@]}" -d "$4")"
  else
    out="$(curl -s -w '\n%{http_code}' -b "$1" -X "$2" "$3")"
  fi
  echo "$out" >>"$tmp/responses.log"
  echo "$(echo "$out" | tail -n1) $(echo "$out" | sed '$d')"
}
code() { echo "${1%% *}"; }
body() { echo "${1#* }"; }
signup() {
  curl -s -c "$1" -X POST "$base/api/auth/sign-up/email" "${json[@]}" -H "Origin: $base" \
    -d "{\"name\":\"$2\",\"email\":\"$2-$run_id@example.com\",\"password\":\"correct-horse-battery\"}" >/dev/null
}

signup "$tmp/a" alice
signup "$tmp/b" bob
ws="$(body "$(call "$tmp/a" POST "$api/workspaces" '{"name":"W"}')" | jq -r .id)"
srv="$(body "$(call "$tmp/a" POST "$api/workspaces/$ws/servers" '{"name":"Main"}')" | jq -r .id)"

# =============================== set up tools ===============================
call "$tmp/a" POST "$api/workspaces/$ws/secrets" '{"name":"api-bearer","secret":{"type":"bearer","token":"bearer-token-12345"}}' >/dev/null
call "$tmp/a" POST "$api/workspaces/$ws/secrets" '{"name":"api-header","secret":{"type":"apiKey","name":"X-Api-Key","in":"header","value":"header-key-12345"}}' >/dev/null
call "$tmp/a" POST "$api/workspaces/$ws/secrets" '{"name":"api-query","secret":{"type":"apiKey","name":"api_key","in":"query","value":"query-key-12345"}}' >/dev/null
call "$tmp/a" POST "$api/workspaces/$ws/secrets" '{"name":"api-basic","secret":{"type":"basic","username":"tester","password":"basic-pass-12345"}}' >/dev/null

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

t_header="$(new_tool "$(rest_tool check_header get /key-header secret:api-header)")"
t_query="$(new_tool "$(rest_tool check_query get /key-query secret:api-query)")"
t_bearer="$(new_tool "$(rest_tool check_bearer get /bearer secret:api-bearer)")"
t_basic="$(new_tool "$(rest_tool check_basic get /basic secret:api-basic)")"
t_item="$(new_tool "$(rest_tool get_item get '/items/{id}' '' '.inputSchema = {type:"object", properties:{id:{type:"string", description:"The item id."}}, required:["id"]} | .source.parameters = [{name:"id", in:"path"}]')")"
t_make="$(new_tool "$(rest_tool create_item post /items '' '.inputSchema = {type:"object", properties:{body:{type:"object", description:"The item to create."}}, required:["body"]} | .source.bodyProperty = "body" | .source.bodyContentType = "application/json"')")"

# Python tools come from a real file through the real importer.
cat >"$tmp/tools.py" <<'PY'
"""Test tools, including hostile ones."""


def add(a: int, b: int) -> dict:
    """Add two numbers and return the sum."""
    print("adding", a, b)
    return {"sum": a + b}


def read_file(path: str) -> str:
    """Read a text file and return its contents."""
    return open(path).read()


def write_file(path: str) -> str:
    """Write a file somewhere."""
    open(path, "w").write("escaped")
    return "written"


def reach_network(host: str, port: int) -> str:
    """Open a TCP connection to a host and port."""
    import socket

    socket.create_connection((host, port), timeout=3).close()
    return "connected"


def show_environment() -> dict:
    """Return every environment variable the tool can see."""
    import os

    return dict(os.environ)


def explode() -> int:
    """Always raises."""
    raise ValueError("this tool always fails")
PY
imp="$(call "$tmp/a" POST "$api/servers/$srv/imports/python" "$(jq -n --rawfile c "$tmp/tools.py" '{files: [{path: "tools.py", content: $c}]}')")"
check "setup: six Python tools imported through the real importer" 6 "$(body "$imp" | jq '.created | length')"
tid() { call "$tmp/a" GET "$api/servers/$srv/tools" | sed 's/^[0-9]* //' | jq -r --arg n "$1" '.[] | select(.definition.name == $n) | .id'; }
t_add="$(tid add)"; t_read="$(tid read_file)"; t_write="$(tid write_file)"; t_net="$(tid reach_network)"; t_env="$(tid show_environment)"; t_boom="$(tid explode)"

invoke() { call "$tmp/a" POST "$api/tools/$1/call" "$2"; }

# =============================== M4-D1: every tool can be called directly ===============================
for spec in "check_header $t_header" "check_query $t_query" "check_bearer $t_bearer" "check_basic $t_basic"; do
  set -- $spec
  check "M4-D1 REST tool $1 returns 200 using its vault secret" 200 "$(body "$(invoke "$2" '{"arguments":{}}')" | jq -r .status)"
done
r="$(invoke "$t_item" '{"arguments":{"id":"42"}}')"
check "M4-D1 REST tool with a path input" "42" "$(body "$r" | jq -r '.body | fromjson | .id')"
r="$(invoke "$t_make" '{"arguments":{"body":{"n":1}}}')"
check "M4-D1 REST tool with a JSON body" "1" "$(body "$r" | jq -r '.body | fromjson | .received.n')"
r="$(invoke "$t_add" '{"arguments":{"a":2,"b":5}}')"
check "M4-D1 Python tool runs in the sandbox and returns its value" 7 "$(body "$r" | jq -r '.body | fromjson | .sum')"
check "M4-D1 ...and its printed output is reported" "adding 2 5" "$(body "$r" | jq -r '.python.stdout' | tr -d '\n')"
check "M4-D1 ...with the isolation backend named" "true" "$(body "$r" | jq '.python.backend | IN("seatbelt","bubblewrap")')"
r="$(invoke "$t_boom" '{"arguments":{}}')"
check "M4-D1 a Python tool that raises is a clear error result" "ValueError" "$(body "$r" | jq -r '.python.error.type')"
check "M4-D1 an input that breaks the schema is refused before running" 400 "$(code "$(invoke "$t_add" '{"arguments":{"a":"two","b":5}}')")"

# =============================== M4-D4: a hostile Python tool ===============================
echo "TOP-SECRET-FILE-CONTENT-$run_id" >"$tmp/secret.txt"
r="$(invoke "$t_read" "$(jq -n --arg p "$tmp/secret.txt" '{arguments:{path:$p}}')")"
check "M4-D4 reading a file outside the sandbox is blocked" "PermissionError" "$(body "$r" | jq -r '.python.error.type')"
check "M4-D4 ...and the file's content is nowhere in the reply" "false" "$(echo "$r" | grep -q "TOP-SECRET-FILE-CONTENT" && echo true || echo false)"
check "M4-D4 reading /etc/passwd is blocked" "PermissionError" "$(body "$(invoke "$t_read" '{"arguments":{"path":"/etc/passwd"}}')" | jq -r '.python.error.type')"
check "M4-D4 reading the app's own source is blocked" "PermissionError" "$(body "$(invoke "$t_read" "$(jq -n --arg p "$root/README.md" '{arguments:{path:$p}}')")" | jq -r '.python.error.type')"
before="$(curl -s "$upstream/__log" | jq length)"
r="$(invoke "$t_net" "$(jq -n --argjson port "$up_port" '{arguments:{host:"127.0.0.1",port:$port}}')")"
check "M4-D4 opening a connection to a local service is blocked" "PermissionError" "$(body "$r" | jq -r '.python.error.type')"
check "M4-D4 ...and the service never saw it" "$before" "$(curl -s "$upstream/__log" | jq length)"
r="$(invoke "$t_net" '{"arguments":{"host":"1.1.1.1","port":80}}')"
check "M4-D4 reaching the internet is blocked" "false" "$(body "$r" | jq '.ok')"
r="$(invoke "$t_write" "$(jq -n --arg p "$tmp/escaped.txt" '{arguments:{path:$p}}')")"
check "M4-D4 writing outside the sandbox is blocked" "false" "$([ -e "$tmp/escaped.txt" ] && echo true || echo false)"
r="$(invoke "$t_env" '{"arguments":{}}')"
check "M4-D4 the tool sees no environment variables of the app" "0" "$(body "$r" | jq -r '.body | fromjson | [keys[] | select(test("^(ANTHROPIC|VAULT|BETTER|PGLITE|SANDBOX|IMPORTER|HOME|PATH|USER)"))] | length')"

# =============================== M4-D2 / M4-D3: Try Chat on both models ===============================
check "M4-D2 the chat is configured and offers two models" "claude-sonnet-5-5 claude-haiku-5-5" \
  "$(body "$(call "$tmp/a" GET "$api/chat/config")" | jq -r '[.models[].id] | join(" ")')"

for model in claude-sonnet-5-5 claude-haiku-5-5; do
  seen="$(curl -s "$upstream/__log" | jq length)"
  msg='Please do this: CALL check_bearer {} THEN CALL get_item {"id":"a b"} THEN CALL create_item {"body":{"n":3}} THEN CALL add {"a":4,"b":5}'
  r="$(call "$tmp/a" POST "$api/servers/$srv/chat" "$(jq -n --arg m "$model" --arg t "$msg" '{model:$m, message:$t}')")"
  check "M4-D2 $model: a four-step task finishes" "end_turn" "$(body "$r" | jq -r .stopReason)"
  check "M4-D2 $model: all four steps are in the answer" "true" "$(body "$r" | jq '.reply | contains("Finished 4 step(s)")')"
  check "M4-D3 $model: four calls are in the trace, in order" "check_bearer get_item create_item add" "$(body "$r" | jq -r '[.trace[].tool] | join(" ")')"
  check "M4-D3 $model: each entry has its inputs" '[{},{"id":"a b"},{"body":{"n":3}},{"a":4,"b":5}]' "$(body "$r" | jq -c '[.trace[].input]')"
  # The three REST entries match, one for one, what the upstream API recorded.
  heard="$(curl -s "$upstream/__log" | jq -c --argjson s "$seen" '.[$s:] | map(.method + " " + .url)')"
  claimed="$(body "$r" | jq -c '[.trace[] | select(.kind == "rest") | .request.method + " " + (.request.url | sub("^https?://[^/]+"; ""))]')"
  check "M4-D3 $model: the trace's upstream requests equal the API's own log" "$heard" "$claimed"
  check "M4-D3 $model: REST responses are in the trace" "200 200 200" "$(body "$r" | jq -r '[.trace[] | select(.kind == "rest") | .response.status | tostring] | join(" ")')"
  check "M4-D3 $model: the Python call is traced with its file and function" "tools.py::add" "$(body "$r" | jq -r '.trace[3].python | "\(.file)::\(.function)"')"
  check "M4-D3 $model: ...and what it printed" "true" "$(body "$r" | jq '.trace[3].python.stdout | contains("adding")')"
  check "M4-D3 $model: the credential is hidden in the trace" "[redacted]" "$(body "$r" | jq -r '.trace[0].request.headers.authorization')"
  run_ids="$run_ids $(body "$r" | jq -r .runId)"
done
check "M4-D2 each model was really the one asked (the stand-in's own record)" "claude-sonnet-5-5 claude-haiku-5-5" \
  "$(grep -o 'model=[a-z0-9-]*' "$tmp/model.log" | sed 's/model=//' | awk '!s[$0]++' | tr '\n' ' ' | sed 's/ $//')"

# A chat carries on, and a failed tool is shown honestly.
first_run="$(set -- $run_ids; echo "$1")"
r="$(call "$tmp/a" POST "$api/servers/$srv/chat" "$(jq -n --arg id "$first_run" '{runId:$id, model:"claude-sonnet-5-5", message:"CALL nope {} THEN CALL get_item {}"}')")"
check "M4-D3 a second message continues the same chat, numbering on" "5 6" "$(body "$r" | jq -r '[.trace[].seq | tostring] | join(" ")')"
check "M4-D3 an unknown tool and bad arguments are traced as errors" "unknown_tool invalid_arguments" "$(body "$r" | jq -r '[.trace[].error.code] | join(" ")')"
check "M4-D2 a chat cannot switch models part-way" 400 "$(code "$(call "$tmp/a" POST "$api/servers/$srv/chat" "$(jq -n --arg id "$first_run" '{runId:$id, model:"claude-haiku-5-5", message:"hi"}')")")"
stored="$(call "$tmp/a" GET "$api/servers/$srv/chat/$first_run")"
check "M4-D3 the stored chat has all six traced calls" 6 "$(body "$stored" | jq '.trace | length')"

# =============================== boundaries ===============================
check "M4 a stranger cannot read a chat" 404 "$(code "$(call "$tmp/b" GET "$api/servers/$srv/chat/$first_run")")"
check "M4 a stranger cannot chat with the server's tools" 404 "$(code "$(call "$tmp/b" POST "$api/servers/$srv/chat" '{"model":"claude-sonnet-5-5","message":"hi"}')")"
check "M4 a stranger cannot call a Python tool" 404 "$(code "$(call "$tmp/b" POST "$api/tools/$t_add/call" '{"arguments":{"a":1,"b":1}}')")"
check "M4 an unknown model is refused" 400 "$(code "$(call "$tmp/a" POST "$api/servers/$srv/chat" '{"model":"gpt-4","message":"hi"}')")"
check "M4 a model API failure is a clear 502" 502 "$(code "$(call "$tmp/a" POST "$api/servers/$srv/chat" '{"model":"claude-sonnet-5-5","message":"FAIL 529"}')")"

# =============================== nothing secret anywhere ===============================
leaks=0
for secret in bearer-token-12345 header-key-12345 query-key-12345 basic-pass-12345 fake-key-for-the-stand-in; do
  grep -qF -- "$secret" "$tmp/responses.log" && { echo "     found in API responses: $secret"; leaks=1; }
  grep -qF -- "$secret" "$tmp/app.log" && { echo "     found in the app log: $secret"; leaks=1; }
done
check "M4 no credential appears in any API response or in the app log" 0 "$leaks"

[ "$fail" -eq 0 ] && echo "PASS: M4 walkthrough"
exit "$fail"

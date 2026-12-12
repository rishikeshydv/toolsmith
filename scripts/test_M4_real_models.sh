#!/usr/bin/env bash
# Runs Try Chat against the REAL Anthropic models (claude-sonnet-5-5 and claude-haiku-5-5) with a multi-step
# task in plain English. Starts its own app, importer, sandbox worker and test upstream API. Needs
# ANTHROPIC_API_KEY in the environment or in the repo's .env (never printed). This spends a small amount of API usage.
# Usage: scripts/test_M4_real_models.sh [app-port] [upstream-port] [unused] [importer-port] [sandbox-port]
# Needs: node, pnpm, uv, curl, jq, openssl. Run `make install` first.
#
#   M4-D1  every tool on a server can be called directly (REST of each auth type, and Python)
#   M4-D2  Try Chat works with each of the two models (against the stand-in; a real run needs ANTHROPIC_API_KEY)
#   M4-D3  every tool call in a chat is in the trace with inputs, upstream request and response, and the
#          trace matches what the upstream API itself recorded
#   M4-D4  a hostile Python tool cannot read files, reach the network or see the environment
set -uo pipefail

# The key comes from the environment, or from a .env file in this checkout or in the main checkout when
# this is a git worktree. It is only passed on to the app and never printed.
if [ -z "${ANTHROPIC_API_KEY:-}" ]; then
  here="$(cd "$(dirname "$0")/.." && pwd)"
  main="$(cd "$here" && cd "$(git rev-parse --git-common-dir 2>/dev/null)/.." 2>/dev/null && pwd)"
  for candidate in "$here/.env" "$main/.env"; do
    if [ -f "$candidate" ]; then
      set -a
      # shellcheck disable=SC1090
      . "$candidate"
      set +a
      break
    fi
  done
fi
if [ -z "${ANTHROPIC_API_KEY:-}" ]; then echo "FAIL no ANTHROPIC_API_KEY (environment or .env)"; exit 1; fi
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
ANTHROPIC_API_KEY="$ANTHROPIC_API_KEY" \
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


# =============================== real models ===============================
check "chat is configured with the key" "true" "$(body "$(call "$tmp/a" GET "$api/chat/config")" | jq '.configured')"
check "two models are offered" "claude-sonnet-5-5 claude-haiku-5-5" \
  "$(body "$(call "$tmp/a" GET "$api/chat/config")" | jq -r '[.models[].id] | join(" ")')"

task='Use the tools I gave you, in this order, and tell me what each returned: first check the bearer-protected route (check_bearer), then fetch the item with id "widget 7" (get_item), then create an item whose body is {"name":"gizmo","count":3} (create_item), and finally add 17 and 25 with the add tool. Report the four results briefly.'

for model in claude-sonnet-5-5 claude-haiku-5-5; do
  seen="$(curl -s "$upstream/__log" | jq length)"
  r="$(call "$tmp/a" POST "$api/servers/$srv/chat" "$(jq -n --arg m "$model" --arg t "$task" '{model:$m, message:$t}')")"
  echo "     $model: status $(code "$r"), stop reason $(body "$r" | jq -r '.stopReason // .error.code'), steps $(body "$r" | jq -r '.steps // "?"'), tools called: $(body "$r" | jq -r '[.trace[]?.tool] | join(", ")')"
  check "$model: the call succeeds" 200 "$(code "$r")"
  check "$model: the model finishes by itself" "end_turn" "$(body "$r" | jq -r '.stopReason')"
  tools_called="$(body "$r" | jq -r '[.trace[].tool] | sort | join(" ")')"
  check "$model: it called all four tools" "add check_bearer create_item get_item" "$tools_called"
  check "$model: every traced call has an answer or an error" "true" "$(body "$r" | jq '[.trace[] | (.response != null or .error != null or .python != null)] | all')"
  check "$model: the item id with a space was passed through" "true" "$(body "$r" | jq '[.trace[] | select(.tool == "get_item") | .input.id] | any(. == "widget 7")')"
  check "$model: the sum 42 is in the reply" "true" "$(body "$r" | jq '.reply | contains("42")')"
  heard="$(curl -s "$upstream/__log" | jq -c --argjson s "$seen" '.[$s:] | map(.method + " " + .url) | sort')"
  claimed="$(body "$r" | jq -c '[.trace[] | select(.kind == "rest") | .request.method + " " + (.request.url | sub("^https?://[^/]+"; ""))] | sort')"
  check "$model: the trace's upstream requests equal the API's own log" "$heard" "$claimed"
  check "$model: the credential is hidden in the trace" "true" "$(body "$r" | jq '[.trace[] | select(.kind == "rest") | .request.headers.authorization // "none"] | all(. == "none" or . == "[redacted]")')"
  first_run="$(body "$r" | jq -r .runId)"
  r2="$(call "$tmp/a" POST "$api/servers/$srv/chat" "$(jq -n --arg id "$first_run" --arg m "$model" '{runId:$id, model:$m, message:"Now add 100 and 1 with the add tool and give me just the number."}')")"
  check "$model: a follow-up message continues the same chat" "true" "$(body "$r2" | jq --arg id "$first_run" '.runId == $id and (.reply | contains("101"))')"
done

# The key must not be anywhere it should not be.
leaks=0
for f in "$tmp/responses.log" "$tmp/app.log" "$tmp/sandbox.log" "$tmp/importer.log"; do
  grep -qF -- "$ANTHROPIC_API_KEY" "$f" 2>/dev/null && { echo "     key found in $f"; leaks=1; }
done
grep -rqF -- "$ANTHROPIC_API_KEY" "$tmp/data" 2>/dev/null && { echo "     key found in the database files"; leaks=1; }
check "the API key is in no response, log or database file" 0 "$leaks"

if [ "$fail" = 0 ]; then echo "PASS: real-model Try Chat"; else echo "FAILED"; fi
exit "$fail"

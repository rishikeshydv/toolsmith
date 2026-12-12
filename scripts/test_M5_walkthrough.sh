#!/usr/bin/env bash
# Walks M5 over real HTTP: the real Go gateway, the real app, importer and sandbox worker, and a test upstream
# API. Starts all of them itself. No API key is needed.
# Usage: scripts/test_M5_walkthrough.sh [app-port] [upstream-port] [gateway-port] [importer-port] [sandbox-port]
#        (defaults 3550 4550 8580 8551 8552)
# Needs: node, pnpm, uv, go, curl, jq, openssl, npx (the second reference client is downloaded once).
# Set SKIP_NETWORK=1 to skip the checks that install a package from the internet or run the Inspector.
#
#   M5-D1  publishing gives a working MCP endpoint and no process is started for it (the gateway's process id
#          is the same before and after, for two servers)
#   M5-D2  two reference MCP clients (the official Go SDK client and the MCP Inspector CLI) connect, list and call
#          tools of an OpenAPI-style REST server and of a Python server
#   M5-D3  no key, a malformed key, a wrong key, a revoked key and another server's key are all refused (401)
#          and the upstream API sees no request
#   M5-D4  version 2 is published, then calls run in a loop while the endpoint is rolled back and forward:
#          no call fails, and both versions answered
#   M5-D5  one server's key cannot reach another's tools, and each server's REST tool uses its own workspace's
#          credential; no credential appears in any gateway answer or log
set -uo pipefail

app_port="${1:-3550}"
up_port="${2:-4550}"
gw_port="${3:-8580}"
imp_port="${4:-8551}"
sbx_port="${5:-8552}"
base="http://localhost:$app_port"
api="$base/api/v1"
upstream="http://127.0.0.1:$up_port"
gateway="http://127.0.0.1:$gw_port"
root="$(cd "$(dirname "$0")/.." && pwd)"
tmp="$(mktemp -d)"
run_id="$(date +%s)$RANDOM"
fail=0
json=(-H 'Content-Type: application/json')
pids=()
INSPECTOR="@modelcontextprotocol/inspector@1.0.7"

cleanup() {
  for pid in "${pids[@]}"; do kill -- "-$pid" 2>/dev/null || kill "$pid" 2>/dev/null || true; done
  rm -rf "$tmp"
}
trap cleanup EXIT

check() { # check <label> <expected> <actual>
  if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1 (expected '$2', got '$3')"; fail=1; fi
}

# --- start everything ---
gateway_token="$(openssl rand -hex 24)"
go -C "$root/gateway" build -o "$tmp/gateway" . || { echo "FAIL could not build the gateway"; exit 1; }
go -C "$root/gateway" build -o "$tmp/mcpclient" ./cmd/mcpclient || { echo "FAIL could not build the reference client"; exit 1; }
mc="$tmp/mcpclient"

set -m
node "$root/scripts/test-upstream.mjs" "$up_port" >"$tmp/upstream.log" 2>&1 &
pids+=($!)
uv --directory "$root/importer-python" run uvicorn toolsmith_importer.api:create_app --factory --port "$imp_port" >"$tmp/importer.log" 2>&1 &
pids+=($!)
SANDBOX_ALLOW_DEV_MACOS=1 SANDBOX_DEPS_DIR="$tmp/deps" uv --directory "$root/sandbox" run uvicorn toolsmith_sandbox.api:create_app --factory --port "$sbx_port" >"$tmp/sandbox.log" 2>&1 &
pids+=($!)
mkdir -p "$tmp/data"
PGLITE_DIR="$tmp/data/db" \
VAULT_MASTER_KEY="$(openssl rand -base64 32)" \
BETTER_AUTH_SECRET="$(openssl rand -base64 32)" \
ALLOW_PRIVATE_UPSTREAMS=1 \
BETTER_AUTH_URL="$base" \
IMPORTER_URL="http://127.0.0.1:$imp_port" \
SANDBOX_URL="http://127.0.0.1:$sbx_port" \
GATEWAY_TOKEN="$gateway_token" \
GATEWAY_PUBLIC_URL="$gateway" \
  pnpm --dir "$root/app" exec next dev --port "$app_port" >"$tmp/app.log" 2>&1 &
pids+=($!)
GATEWAY_ADDR="127.0.0.1:$gw_port" APP_URL="$base" GATEWAY_TOKEN="$gateway_token" "$tmp/gateway" >"$tmp/gateway.log" 2>&1 &
gw_pid=$!
pids+=($gw_pid)
set +m

wait_for() { curl -s --retry "${3:-60}" --retry-connrefused --retry-delay 1 -o /dev/null "$1" || { echo "FAIL $2 did not start"; tail -20 "$tmp"/*.log; exit 1; }; }
wait_for "$base/sign-in" "the app" 90
wait_for "$upstream/__log" "the test upstream"
wait_for "http://127.0.0.1:$imp_port/healthz" "the importer"
wait_for "http://127.0.0.1:$sbx_port/healthz" "the sandbox worker"
wait_for "$gateway/healthz" "the gateway"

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
upstream_count() { curl -s "$upstream/__log" | jq length; }

signup "$tmp/a" alice
signup "$tmp/b" bob
ws_a="$(body "$(call "$tmp/a" POST "$api/workspaces" '{"name":"A"}')" | jq -r .id)"
ws_b="$(body "$(call "$tmp/b" POST "$api/workspaces" '{"name":"B"}')" | jq -r .id)"
srv_a="$(body "$(call "$tmp/a" POST "$api/workspaces/$ws_a/servers" '{"name":"Alice REST"}')" | jq -r .id)"
srv_py="$(body "$(call "$tmp/a" POST "$api/workspaces/$ws_a/servers" '{"name":"Alice Python"}')" | jq -r .id)"
srv_b="$(body "$(call "$tmp/b" POST "$api/workspaces/$ws_b/servers" '{"name":"Bob REST"}')" | jq -r .id)"

# =============================== set up two servers per source ===============================
# Alice's credential is the one the test upstream accepts; Bob's workspace has a secret of the SAME NAME with a
# different value, so a tool that used the wrong workspace's secret would be refused (401) by the upstream.
call "$tmp/a" POST "$api/workspaces/$ws_a/secrets" '{"name":"api-bearer","secret":{"type":"bearer","token":"bearer-token-12345"}}' >/dev/null
call "$tmp/b" POST "$api/workspaces/$ws_b/secrets" '{"name":"api-bearer","secret":{"type":"bearer","token":"bobs-different-token-98765"}}' >/dev/null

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
new_tool() { body "$(call "$1" POST "$api/servers/$2/tools" "$3")" | jq -r .id; }

item_filter='.inputSchema = {type:"object", properties:{id:{type:"string", description:"The item id."}}, required:["id"]} | .source.parameters = [{name:"id", in:"path"}]'
t_bearer="$(new_tool "$tmp/a" "$srv_a" "$(rest_tool check_bearer get /bearer secret:api-bearer)")"
new_tool "$tmp/a" "$srv_a" "$(rest_tool get_item get '/items/{id}' '' "$item_filter")" >/dev/null
t_which="$(new_tool "$tmp/a" "$srv_a" "$(rest_tool which_version get /items/v1 '')")"
new_tool "$tmp/b" "$srv_b" "$(rest_tool check_bearer get /bearer secret:api-bearer)" >/dev/null
new_tool "$tmp/b" "$srv_b" "$(rest_tool bob_only get /items/bob '')" >/dev/null

cat >"$tmp/tools.py" <<'PY'
"""Test tools."""


def add(a: int, b: int) -> dict:
    """Add two numbers and return the sum."""
    return {"sum": a + b}


def shout(text: str) -> str:
    """Return the text in capitals."""
    return text.upper()
PY
imp="$(call "$tmp/a" POST "$api/servers/$srv_py/imports/python" "$(jq -n --rawfile c "$tmp/tools.py" '{files: [{path: "tools.py", content: $c}]}')")"
check "setup: two Python tools imported through the real importer" 2 "$(body "$imp" | jq '.created | length')"

# =============================== M5-D1: publish gives a live endpoint, nothing new is started ===============================
gw_before="$(pgrep -f "$tmp/gateway" | sort | tr '\n' ' ')"
pub_a="$(call "$tmp/a" POST "$api/servers/$srv_a/publish")"
check "M5-D1 publish returns 201" 201 "$(code "$pub_a")"
check "M5-D1 publish returns the endpoint address" "$gateway/$srv_a/mcp" "$(body "$pub_a" | jq -r .endpoint)"
pub_py="$(call "$tmp/a" POST "$api/servers/$srv_py/publish")"
pub_b="$(call "$tmp/b" POST "$api/servers/$srv_b/publish")"
check "M5-D1 the Python server publishes too" 201 "$(code "$pub_py")"
check "M5-D1 the second workspace's server publishes too" 201 "$(code "$pub_b")"
ep_a="$gateway/$srv_a/mcp"; ep_py="$gateway/$srv_py/mcp"; ep_b="$gateway/$srv_b/mcp"
key_a="$(body "$(call "$tmp/a" POST "$api/servers/$srv_a/access-keys" '{"name":"agent"}')" | jq -r .key)"
key_py="$(body "$(call "$tmp/a" POST "$api/servers/$srv_py/access-keys" '{"name":"agent"}')" | jq -r .key)"
key_b="$(body "$(call "$tmp/b" POST "$api/servers/$srv_b/access-keys" '{"name":"agent"}')" | jq -r .key)"
check "M5-D1 the key has the documented shape" 1 "$(echo "$key_a" | grep -cE '^tsk_[A-Za-z0-9_-]{43}$')"
check "M5-D1 the endpoint answers right after publishing" "check_bearer
get_item
which_version" "$("$mc" -url "$ep_a" -key "$key_a" list | sort)"
gw_after="$(pgrep -f "$tmp/gateway" | sort | tr '\n' ' ')"
check "M5-D1 no new process was started for three published servers" "$gw_before" "$gw_after"
check "M5-D1 the key is shown once: listing keys never returns it" 0 "$(call "$tmp/a" GET "$api/servers/$srv_a/access-keys" | grep -c "$key_a")"

# =============================== M5-D2: two reference clients, two sources ===============================
check "M5-D2 Go SDK client: a REST tool call with its vault credential" "HTTP 200" "$("$mc" -url "$ep_a" -key "$key_a" call check_bearer '{}' | head -1)"
check "M5-D2 Go SDK client: a REST tool with a path input" "42" "$("$mc" -url "$ep_a" -key "$key_a" call get_item '{"id":"42"}' | tail -n +2 | jq -r .id)"
check "M5-D2 Go SDK client: Python tools are listed" "add
shout" "$("$mc" -url "$ep_py" -key "$key_py" list | sort)"
check "M5-D2 Go SDK client: a Python tool runs in the sandbox" 12 "$("$mc" -url "$ep_py" -key "$key_py" call add '{"a":5,"b":7}' | jq -r .sum)"
check "M5-D2 Go SDK client: bad arguments come back as a tool error, not a crash" 1 "$("$mc" -url "$ep_py" -key "$key_py" call add '{"a":"x"}' >/dev/null 2>&1; echo $?)"
if [ "${SKIP_NETWORK:-0}" != "1" ]; then
  insp() { # insp <endpoint> <key> <extra args...>
    local ep="$1" key="$2"; shift 2
    npx -y "$INSPECTOR" --cli "$ep" --transport http --header "Authorization: Bearer $key" "$@" 2>"$tmp/inspector.err"
  }
  check "M5-D2 MCP Inspector: lists the REST server's tools" "check_bearer
get_item
which_version" "$(insp "$ep_a" "$key_a" --method tools/list | jq -r '.tools[].name' | sort)"
  check "M5-D2 MCP Inspector: calls a REST tool" "HTTP 200" "$(insp "$ep_a" "$key_a" --method tools/call --tool-name check_bearer | jq -r '.content[0].text' | head -1)"
  check "M5-D2 MCP Inspector: calls a Python tool" 12 "$(insp "$ep_py" "$key_py" --method tools/call --tool-name add --tool-arg a=5 --tool-arg b=7 | jq -r '.content[0].text | fromjson | .sum')"
fi

# =============================== M5-D3: calls without a valid key are refused ===============================
revoked="$(body "$(call "$tmp/a" POST "$api/servers/$srv_a/access-keys" '{"name":"old"}')")"
revoked_key="$(echo "$revoked" | jq -r .key)"; revoked_id="$(echo "$revoked" | jq -r .id)"
call "$tmp/a" DELETE "$api/servers/$srv_a/access-keys/$revoked_id" >/dev/null
seen="$(upstream_count)"
rpc='{"jsonrpc":"2.0","id":1,"method":"initialize","params":{"protocolVersion":"2025-06-18","capabilities":{},"clientInfo":{"name":"t","version":"1"}}}'
status_with() { # status_with <endpoint> [bearer]
  if [ $# -ge 2 ]; then
    curl -s -o /dev/null -w '%{http_code}' -X POST "$1" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -H "Authorization: Bearer $2" -d "$rpc"
  else
    curl -s -o /dev/null -w '%{http_code}' -X POST "$1" -H 'Content-Type: application/json' -H 'Accept: application/json, text/event-stream' -d "$rpc"
  fi
}
check "M5-D3 no key is refused" 401 "$(status_with "$ep_a")"
check "M5-D3 a malformed key is refused" 401 "$(status_with "$ep_a" "not-a-key")"
check "M5-D3 a well-formed but wrong key is refused" 401 "$(status_with "$ep_a" "tsk_$(printf 'A%.0s' $(seq 43))")"
check "M5-D3 another server's key is refused" 401 "$(status_with "$ep_a" "$key_b")"
check "M5-D3 another workspace's key on the Python server is refused" 401 "$(status_with "$ep_py" "$key_b")"
check "M5-D3 a revoked key is refused" 401 "$(status_with "$ep_a" "$revoked_key")"
check "M5-D3 a server id that does not exist gets the same refusal" 401 "$(status_with "$gateway/00000000-0000-4000-8000-000000000000/mcp" "$key_a")"
check "M5-D3 the 401 asks for a bearer key" 1 "$(curl -s -i -X POST "$ep_a" -d "$rpc" | grep -ci '^www-authenticate: bearer')"
check "M5-D3 the Go SDK client sees the refusal too" "unauthorized" "$("$mc" -url "$ep_a" -key "$key_b" -expect-401 list)"
check "M5-D3 a path that is not /<server>/mcp is a 404" 404 "$(curl -s -o /dev/null -w '%{http_code}' "$gateway/anything")"
check "M5-D3 the upstream API saw no request from any refused call" "$seen" "$(upstream_count)"
check "M5-D3 the valid key still works afterwards" "HTTP 200" "$("$mc" -url "$ep_a" -key "$key_a" call check_bearer '{}' | head -1)"

# =============================== M5-D4: rollback with no failed calls ===============================
which_filter='.source.path = "/items/v2"'
def="$(call "$tmp/a" GET "$api/tools/$t_which" | sed 's/^[0-9]* //' | jq '.definition')"
check "M5-D4 version 1 answers with v1" v1 "$("$mc" -url "$ep_a" -key "$key_a" call which_version '{}' | tail -n +2 | jq -r .id)"
call "$tmp/a" PUT "$api/tools/$t_which" "$(echo "$def" | jq "$which_filter")" >/dev/null
v2="$(call "$tmp/a" POST "$api/servers/$srv_a/publish")"
check "M5-D4 publishing again makes version 2" 2 "$(body "$v2" | jq -r .version)"
check "M5-D4 version 2 answers with v2" v2 "$("$mc" -url "$ep_a" -key "$key_a" call which_version '{}' | tail -n +2 | jq -r .id)"

: >"$tmp/loop.out"; : >"$tmp/loop.fail"
( # calls in a loop, as fast as one client process can go, for the whole switching period
  for i in $(seq 1 60); do
    if out="$("$mc" -url "$ep_a" -key "$key_a" call which_version '{}' 2>&1)"; then
      echo "$out" | tail -n +2 | jq -r .id >>"$tmp/loop.out"
    else
      echo "call $i failed: $out" >>"$tmp/loop.fail"
    fi
  done
) &
loop_pid=$!
( for i in $(seq 1 8); do
    v=$(( (i % 2) + 1 ))
    call "$tmp/a" POST "$api/servers/$srv_a/rollback" "{\"version\":$v}" >/dev/null
    sleep 0.4
  done ) &
switch_pid=$!
wait "$loop_pid" "$switch_pid"
check "M5-D4 no call failed while the endpoint was switched back and forth" 0 "$(wc -l <"$tmp/loop.fail" | tr -d ' ')"
check "M5-D4 all 60 calls were answered" 60 "$(wc -l <"$tmp/loop.out" | tr -d ' ')"
check "M5-D4 every answer came from a published version (v1 or v2)" 0 "$(grep -vcE '^(v1|v2)$' "$tmp/loop.out")"
check "M5-D4 both versions answered during the switching" 2 "$(sort -u "$tmp/loop.out" | wc -l | tr -d ' ')"
call "$tmp/a" POST "$api/servers/$srv_a/rollback" '{"version":1}' >/dev/null
check "M5-D4 after rolling back to version 1, calls answer v1" v1 "$("$mc" -url "$ep_a" -key "$key_a" call which_version '{}' | tail -n +2 | jq -r .id)"
check "M5-D4 rolling back to a version that does not exist is a 404" 404 "$(code "$(call "$tmp/a" POST "$api/servers/$srv_a/rollback" '{"version":99}')")"
versions="$(call "$tmp/a" GET "$api/servers/$srv_a/versions")"
check "M5-D4 the version list marks version 1 as live" 1 "$(body "$versions" | jq '.live')"
call "$tmp/a" POST "$api/servers/$srv_a/rollback" '{"version":2}' >/dev/null

# =============================== M5-D5: servers are isolated ===============================
check "M5-D5 server A's key lists only server A's tools" "check_bearer
get_item
which_version" "$("$mc" -url "$ep_a" -key "$key_a" list | sort)"
check "M5-D5 server B lists only its own tools" "bob_only
check_bearer" "$("$mc" -url "$ep_b" -key "$key_b" list | sort)"
check "M5-D5 A's key cannot call B's tools" "unauthorized" "$("$mc" -url "$ep_b" -key "$key_a" -expect-401 call bob_only '{}')"
check "M5-D5 A's key cannot call B's tool even by a name A also has" "unauthorized" "$("$mc" -url "$ep_b" -key "$key_a" -expect-401 call check_bearer '{}')"
check "M5-D5 A's tool used A's workspace secret (the upstream accepted it)" "HTTP 200" "$("$mc" -url "$ep_a" -key "$key_a" call check_bearer '{}' | head -1)"
check "M5-D5 B's tool used B's own secret of the same name (the upstream refused it)" "HTTP 401" "$("$mc" -url "$ep_b" -key "$key_b" call check_bearer '{}' 2>&1 | head -1)"
check "M5-D5 B cannot use a tool that exists only in A's Python server" "unauthorized" "$("$mc" -url "$ep_py" -key "$key_b" -expect-401 call add '{"a":1,"b":1}')"
check "M5-D5 a tool name from another server is not found inside this one" 1 "$("$mc" -url "$ep_a" -key "$key_a" call add '{"a":1,"b":1}' >/dev/null 2>&1; echo $?)"

# =============================== credentials never leave the vault ===============================
leaks=0
for secret in bearer-token-12345 bobs-different-token-98765 "$key_a" "$key_b" "$key_py" "$revoked_key" "$gateway_token"; do
  for f in "$tmp/gateway.log" "$tmp/responses.log"; do
    if [ "$f" = "$tmp/responses.log" ] && { [ "$secret" = "$key_a" ] || [ "$secret" = "$key_b" ] || [ "$secret" = "$key_py" ] || [ "$secret" = "$revoked_key" ]; }; then continue; fi
    grep -qF -- "$secret" "$f" 2>/dev/null && { echo "     $secret found in $(basename "$f")"; leaks=1; }
  done
done
for ep in "$ep_a" "$ep_b"; do
  for k in "$key_a" "$key_b"; do
    "$mc" -url "$ep" -key "$k" call check_bearer '{}' 2>&1 | grep -E "bearer-token-12345|bobs-different-token-98765" && leaks=1
  done
done
check "no credential or access key appears in the gateway's log or in any API answer" 0 "$leaks"
check "the access keys do not appear in the app's log" 0 "$(grep -cF -e "$key_a" -e "$key_b" -e "$key_py" "$tmp/app.log")"
# Each key is returned once, by the call that creates it, and never again (listing, versions, publishing, errors).
check "an access key appears in exactly one API response: the one that created it" "1 1" "$(grep -cF "$key_a" "$tmp/responses.log") $(grep -cF "$key_b" "$tmp/responses.log")"

# =============================== pinned dependencies (M5-T4) ===============================
if [ "${SKIP_NETWORK:-0}" != "1" ]; then
  cat >"$tmp/deps_tools.py" <<'PY'
"""Uses a pinned package."""


def encode_host(name: str) -> str:
    """Return the internationalised host name in its ASCII form."""
    import idna

    return idna.encode(name).decode()
PY
  srv_dep="$(body "$(call "$tmp/a" POST "$api/workspaces/$ws_a/servers" '{"name":"Alice deps"}')" | jq -r .id)"
  call "$tmp/a" POST "$api/servers/$srv_dep/imports/python" "$(jq -n --rawfile c "$tmp/deps_tools.py" '{files: [{path: "deps_tools.py", content: $c}]}')" >/dev/null
  check "M5-T4 a range is not accepted as a requirement" 400 "$(code "$(call "$tmp/a" PUT "$api/servers/$srv_dep/requirements" '{"requirements":["idna>=3"]}')")"
  check "M5-T4 exact pins are accepted" 200 "$(code "$(call "$tmp/a" PUT "$api/servers/$srv_dep/requirements" '{"requirements":["idna==3.7"]}')")"
  pub_dep="$(call "$tmp/a" POST "$api/servers/$srv_dep/publish")"
  check "M5-T4 publishing builds the pinned packages" 201 "$(code "$pub_dep")"
  key_dep="$(body "$(call "$tmp/a" POST "$api/servers/$srv_dep/access-keys" '{"name":"agent"}')" | jq -r .key)"
  check "M5-T4 a tool imports its pinned package inside the sandbox" "xn--bcher-kva.de" "$("$mc" -url "$gateway/$srv_dep/mcp" -key "$key_dep" call encode_host '{"name":"bücher.de"}' | jq -r .)"
fi

if [ "$fail" = 0 ]; then echo "PASS: M5 walkthrough"; else echo "FAILED"; tail -5 "$tmp/gateway.log"; fi
exit "$fail"

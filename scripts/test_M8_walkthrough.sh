#!/usr/bin/env bash
# Walks M8 over real HTTP, with a real MCP server as the upstream: Toolsmith's own Go gateway.
# Server A (REST and Python tools) is published through the gateway. Server B imports A's endpoint as an
# MCP upstream, with A's access key held in B's vault. Starts the app, importer, sandbox worker, gateway and
# a test upstream API itself. No model API key is needed.
# Usage: scripts/test_M8_walkthrough.sh [app-port] [upstream-port] [gateway-port] [importer-port] [sandbox-port]
#        (defaults 3580 4580 8590 8581 8582)
# Needs: node (22.12+), pnpm, uv, go, curl, jq, openssl; npm, unzip and network access for the export check
# (set SKIP_NETWORK=1 to skip it).
#
#   M8-D1  B imports exactly A's tools, with A's names and input schemas; stdio, non-MCP, redirecting and
#          refusing addresses are refused with clear messages and nothing is saved
#   M8-D2  every imported tool is called from the playground and through B's own published endpoint with a
#          real MCP client; same answers as through A; no credential in any answer or response
#   M8-D3  (the hostile cases are in the unit tests against stand-in upstreams; here: redirect, non-MCP, 401)
#   M8-D4  refresh: a new upstream tool waits as a suggestion, publishing is held until it is accepted, and a
#          tool the upstream dropped is reported and kept
#   M8-D5  the exported project forwards the same calls and holds no credential
set -uo pipefail

app_port="${1:-3580}"
up_port="${2:-4580}"
gw_port="${3:-8590}"
imp_port="${4:-8581}"
sbx_port="${5:-8582}"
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

# `next dev` rewrites app/tsconfig.json when it starts; put the file back as it was.
cp "$root/app/tsconfig.json" "$tmp-tsconfig.json"
cleanup() {
  for pid in "${pids[@]}"; do kill -- "-$pid" 2>/dev/null || kill "$pid" 2>/dev/null || true; done
  cp "$tmp-tsconfig.json" "$root/app/tsconfig.json" 2>/dev/null; rm -f "$tmp-tsconfig.json"
  rm -rf "$tmp" "$root/app/.next-m8-$app_port"
}
trap cleanup EXIT

check() { # check <label> <expected> <actual>
  if [ "$2" = "$3" ]; then echo "ok   $1"; else echo "FAIL $1 (expected '$2', got '$3')"; fail=1; fi
}
check_has() { # check_has <label> <needle> <haystack>
  if printf '%s' "$3" | grep -qF -- "$2"; then echo "ok   $1"; else echo "FAIL $1 (no '$2' in '$3')"; fail=1; fi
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
NEXT_DIST_DIR=".next-m8-$app_port" \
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
pids+=($!)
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
  # The one answer that shows an access key is the answer that creates it.
  case "$3" in *access-keys*) ;; *) echo "$out" >>"$tmp/responses.log" ;; esac
  echo "$(echo "$out" | tail -n1) $(echo "$out" | sed '$d')"
}
code() { echo "${1%% *}"; }
body() { echo "${1#* }"; }
signup() {
  curl -s -c "$1" -X POST "$base/api/auth/sign-up/email" "${json[@]}" -H "Origin: $base" \
    -d "{\"name\":\"$2\",\"email\":\"$2-$run_id@example.com\",\"password\":\"correct-horse-battery\"}" >/dev/null
}

signup "$tmp/a" alice
ws="$(body "$(call "$tmp/a" POST "$api/workspaces" '{"name":"W"}')" | jq -r .id)"
srv_a="$(body "$(call "$tmp/a" POST "$api/workspaces/$ws/servers" '{"name":"Source"}')" | jq -r .id)"
srv_b="$(body "$(call "$tmp/a" POST "$api/workspaces/$ws/servers" '{"name":"Consumer"}')" | jq -r .id)"

# =============================== server A: the real upstream, through the real gateway ===============================
call "$tmp/a" POST "$api/workspaces/$ws/secrets" '{"name":"api-bearer","secret":{"type":"bearer","token":"bearer-token-12345"}}' >/dev/null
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
new_tool() { body "$(call "$tmp/a" POST "$api/servers/$1/tools" "$2")" | jq -r .id; }
item_filter='.inputSchema = {type:"object", properties:{id:{type:"string", description:"The item id."}}, required:["id"]} | .source.parameters = [{name:"id", in:"path"}]'
new_tool "$srv_a" "$(rest_tool check_bearer get /bearer secret:api-bearer)" >/dev/null
new_tool "$srv_a" "$(rest_tool get_item get '/items/{id}' '' "$item_filter")" >/dev/null
cat >"$tmp/tools.py" <<'PY'
"""Test tools."""


def add(a: int, b: int) -> dict:
    """Add two numbers and return the sum."""
    return {"sum": a + b}
PY
call "$tmp/a" POST "$api/servers/$srv_a/imports/python" "$(jq -n --rawfile c "$tmp/tools.py" '{files: [{path: "tools.py", content: $c}]}')" >/dev/null
call "$tmp/a" POST "$api/servers/$srv_a/publish" >/dev/null
key_a="$(body "$(call "$tmp/a" POST "$api/servers/$srv_a/access-keys" '{"name":"consumer"}')" | jq -r .key)"
ep_a="$gateway/$srv_a/mcp"
a_tools="$("$mc" -url "$ep_a" -key "$key_a" list | sort)"
check "setup: A's real endpoint lists its three tools" "add
check_bearer
get_item" "$a_tools"

# =============================== M8-D1: B imports A as an MCP upstream ===============================
call "$tmp/a" POST "$api/workspaces/$ws/secrets" "$(jq -n --arg k "$key_a" '{name:"gw-key", secret:{type:"bearer", token:$k}}')" >/dev/null
listing="$(call "$tmp/a" POST "$api/servers/$srv_b/imports/mcp/list" "$(jq -n --arg u "$ep_a" '{url:$u, secret:"gw-key"}')")"
check "M8-D1 the preview answers 200" 200 "$(code "$listing")"
check "M8-D1 the preview names A's tools and saves nothing" "add check_bearer get_item" "$(body "$listing" | jq -r '[.tools[].name] | sort | join(" ")')"
check "M8-D1 nothing is saved by a preview" 0 "$(body "$(call "$tmp/a" GET "$api/servers/$srv_b/tools")" | jq length)"

imp="$(call "$tmp/a" POST "$api/servers/$srv_b/imports/mcp" "$(jq -n --arg u "$ep_a" '{url:$u, secret:"gw-key"}')")"
check "M8-D1 the import answers 200" 200 "$(code "$imp")"
check "M8-D1 three tools are created" 3 "$(body "$imp" | jq '.created | length')"
b_tools="$(call "$tmp/a" GET "$api/servers/$srv_b/tools")"
check "M8-D1 B holds the same tool names as A" "$a_tools" "$(body "$b_tools" | jq -r '.[].definition.name' | sort)"
check "M8-D1 they are mcp tools that point at A's endpoint" "mcp $ep_a" "$(body "$b_tools" | jq -r '[.[0].definition | .executionType, .source.upstreamUrl] | join(" ")')"
check "M8-D1 the credential is a vault reference, never the key" "secret:gw-key" "$(body "$b_tools" | jq -r '.[0].definition.authRef')"
a_item_schema="$(body "$(call "$tmp/a" GET "$api/servers/$srv_a/tools")" | jq -S -c '.[] | select(.definition.name=="get_item") | .definition.inputSchema')"
b_item_schema="$(body "$b_tools" | jq -S -c '.[] | select(.definition.name=="get_item") | .definition.inputSchema')"
check "M8-D1 an input schema comes across exactly" "$a_item_schema" "$b_item_schema"
b_id() { body "$b_tools" | jq -r --arg n "$1" '.[] | select(.definition.name==$n) | .id'; }

stdio="$(call "$tmp/a" POST "$api/servers/$srv_b/imports/mcp" '{"url":"npx some-mcp-server"}')"
check "M8-D1 a stdio command is refused" 400 "$(code "$stdio")"
check_has "M8-D1 and the message explains stdio" "stdio" "$(body "$stdio")"
page="$(call "$tmp/a" POST "$api/servers/$srv_b/imports/mcp" "$(jq -n --arg u "$upstream/echo" '{url:$u}')")"
check "M8-D1 an address that is not an MCP server is refused" "not_an_mcp_server" "$(body "$page" | jq -r .error.code)"
redirect="$(call "$tmp/a" POST "$api/servers/$srv_b/imports/mcp" "$(jq -n --arg u "$upstream/redirect" '{url:$u}')")"
check "M8-D1 a redirect is not followed" "upstream_redirect" "$(body "$redirect" | jq -r .error.code)"
call "$tmp/a" POST "$api/workspaces/$ws/secrets" '{"name":"bad-key","secret":{"type":"bearer","token":"tsk_0000000000000000000000000000000000000000000"}}' >/dev/null
refused="$(call "$tmp/a" POST "$api/servers/$srv_b/imports/mcp" "$(jq -n --arg u "$ep_a" '{url:$u, secret:"bad-key"}')")"
check "M8-D1 a refused credential is reported" "upstream_unauthorized" "$(body "$refused" | jq -r .error.code)"
check "M8-D1 none of the refusals saved anything" 3 "$(body "$(call "$tmp/a" GET "$api/servers/$srv_b/tools")" | jq length)"

# =============================== M8-D2: calls, from the playground and from B's own endpoint ===============================
via_a="$("$mc" -url "$ep_a" -key "$key_a" call get_item '{"id":"7"}')"
pg="$(call "$tmp/a" POST "$api/tools/$(b_id get_item)/call" '{"arguments":{"id":"7"}}')"
check "M8-D2 the playground call through B succeeds" true "$(body "$pg" | jq -r .ok)"
check "M8-D2 it returns what A's endpoint returns" "$via_a" "$(body "$pg" | jq -r .body)"
check "M8-D2 the trace names the call as an MCP call" "MCP" "$(body "$pg" | jq -r .method)"
bearer="$(call "$tmp/a" POST "$api/tools/$(b_id check_bearer)/call" '{"arguments":{}}')"
check_has "M8-D2 the credentialed REST tool behind A works through B" "HTTP 200" "$(body "$bearer" | jq -r .body)"
py="$(call "$tmp/a" POST "$api/tools/$(b_id add)/call" '{"arguments":{"a":2,"b":40}}')"
check_has "M8-D2 the Python tool behind A works through B" '"sum": 42' "$(body "$py" | jq -r .body | sed 's/:42/: 42/;s/"sum":/"sum": /;s/:  /: /')"
bad="$(call "$tmp/a" POST "$api/tools/$(b_id add)/call" '{"arguments":{"a":1}}')"
check "M8-D2 a missing argument is refused before anything is sent" 400 "$(code "$bad")"

call "$tmp/a" POST "$api/servers/$srv_b/publish" >/dev/null
key_b="$(body "$(call "$tmp/a" POST "$api/servers/$srv_b/access-keys" '{"name":"agent"}')" | jq -r .key)"
ep_b="$gateway/$srv_b/mcp"
check "M8-D2 B's own endpoint lists the same tools" "$a_tools" "$("$mc" -url "$ep_b" -key "$key_b" list | sort)"
check "M8-D2 a real MCP client gets the same answer through B's endpoint" "$via_a" "$("$mc" -url "$ep_b" -key "$key_b" call get_item '{"id":"7"}')"
"$mc" -url "$ep_b" -key tsk_wrongwrongwrongwrongwrongwrongwrongwrongwro -expect-401 list >/dev/null 2>&1
check "M8-D2 a wrong key is refused at B's endpoint" 0 "$?"
leaks=0
for secret in "$key_a" "bearer-token-12345" "$key_b"; do
  grep -qF -- "$secret" "$tmp/responses.log" && { echo "     found a credential in the recorded answers"; leaks=1; }
done
check "M8-D2 no credential appears in any answer the app gave" 0 "$leaks"
leaks=0
for secret in "$key_a" "bearer-token-12345"; do
  grep -qF -- "$secret" "$tmp/app.log" "$tmp/gateway.log" "$tmp/importer.log" && { echo "     found a credential in a log"; leaks=1; }
done
check "M8-D2 no credential appears in the app or gateway logs" 0 "$leaks"

# =============================== M8-D4: refresh ===============================
none="$(call "$tmp/a" POST "$api/servers/$srv_b/imports/mcp/refresh" "$(jq -n --arg u "$ep_a" '{url:$u}')")"
check "M8-D4 nothing changed means nothing to decide" "0 0 0 3" "$(body "$none" | jq -r '[(.added|length), (.changed|length), (.removed|length), .unchanged] | map(tostring) | join(" ")')"
new_tool "$srv_a" "$(rest_tool extra_tool get /items/v1 '')" >/dev/null
call "$tmp/a" POST "$api/servers/$srv_a/publish" >/dev/null
fresh="$(call "$tmp/a" POST "$api/servers/$srv_b/imports/mcp/refresh" "$(jq -n --arg u "$ep_a" '{url:$u}')")"
check "M8-D4 the new upstream tool is reported" "extra_tool" "$(body "$fresh" | jq -r '.added | join(",")')"
held="$(call "$tmp/a" POST "$api/servers/$srv_b/publish")"
check "M8-D4 publishing is held while it waits" 409 "$(code "$held")"
check "M8-D4 with the reason" "suggestions_pending" "$(body "$held" | jq -r .error.code)"
extra_id="$(body "$(call "$tmp/a" GET "$api/servers/$srv_b/tools")" | jq -r '.[] | select(.definition.name=="extra_tool") | .id')"
blocked="$(call "$tmp/a" POST "$api/tools/$extra_id/call" '{"arguments":{}}')"
check "M8-D4 it cannot be run until accepted" 409 "$(code "$blocked")"
accept="$(call "$tmp/a" POST "$api/tools/$extra_id/accept")"
check "M8-D4 accepting it works" 200 "$(code "$accept")"
check "M8-D4 then publishing works" 201 "$(code "$(call "$tmp/a" POST "$api/servers/$srv_b/publish")")"
check "M8-D4 and B's endpoint lists the new tool" "extra_tool" "$("$mc" -url "$ep_b" -key "$key_b" list | grep -c extra_tool | sed 's/1/extra_tool/')"

call "$tmp/a" POST "$api/servers/$srv_a/rollback" '{"version":1}' >/dev/null
gone="$(call "$tmp/a" POST "$api/servers/$srv_b/imports/mcp/refresh" "$(jq -n --arg u "$ep_a" '{url:$u}')")"
check "M8-D4 a tool the upstream dropped is reported" "extra_tool" "$(body "$gone" | jq -r '.removed | join(",")')"
check "M8-D4 and kept on B" 1 "$(body "$(call "$tmp/a" GET "$api/servers/$srv_b/tools")" | jq '[.[] | select(.definition.name=="extra_tool")] | length')"
dropped="$(call "$tmp/a" POST "$api/tools/$extra_id/call" '{"arguments":{}}')"
check "M8-D4 calling it fails, as an error result" false "$(body "$dropped" | jq -r .ok)"

# =============================== M8-D5: the export forwards the same calls ===============================
if [ "${SKIP_NETWORK:-0}" = "1" ]; then
  echo "skip M8-D5 (SKIP_NETWORK=1)"
else
  curl -s -b "$tmp/a" -o "$tmp/export.zip" "$api/servers/$srv_b/export"
  mkdir -p "$tmp/out" && unzip -q "$tmp/export.zip" -d "$tmp/out"
  proj="$(echo "$tmp"/out/*)"
  leaks=0
  for form in "$key_a" "$key_b" "bearer-token-12345"; do
    LC_ALL=C grep -qaF -- "$form" "$tmp/export.zip" && leaks=1
    grep -rqF -- "$form" "$proj" && leaks=1
  done
  check "M8-D5 the exported project holds no credential" 0 "$leaks"
  check_has "M8-D5 its README names the upstream and the variable" "TS_SECRET_GW_KEY_TOKEN" "$(cat "$proj/README.md")"
  (cd "$proj" && npm install --no-audit --no-fund >"$tmp/npm.log" 2>&1)
  check "M8-D5 'npm install' succeeds" 0 "$?"
  export TS_SECRET_GW_KEY_TOKEN="$key_a"
  ex="$(node "$root/scripts/mcp-stdio-client.mjs" "$proj" call get_item '{"id":"7"}' 2>&1)"
  check "M8-D5 the export answers as the playground and A's endpoint do" "$via_a" "$ex"
  unset TS_SECRET_GW_KEY_TOKEN
fi

echo
if [ "$fail" = 0 ]; then echo "PASS: M8 walkthrough"; else echo "FAILED: M8 walkthrough"; fi
exit "$fail"

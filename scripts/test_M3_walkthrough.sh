#!/usr/bin/env bash
# Walks M3 over real HTTP. Starts its own app and its own test upstream API, so nothing else needs to run.
# Usage: scripts/test_M3_walkthrough.sh [app-port] [upstream-port]     (defaults 3400 and 4410)
# Needs: node, pnpm, curl, jq, openssl, grep. Run `make install` first.
#
# What it proves:
#   M3-D1  a server can be built and edited with the builder's calls (no hand-written JSON files)
#   M3-D2  each auth type works against an API that requires it
#   M3-D3  planted secrets appear nowhere except encrypted in the vault: not in API responses,
#          not in the app's log, and not in the database files on disk
#   M3-D4  every edit is a new version and can be reverted; removed tools can be restored
set -uo pipefail

app_port="${1:-3400}"
up_port="${2:-4410}"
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

# --- start the test upstream and the app (app data goes to a folder we can search afterwards) ---
set -m
node "$root/scripts/test-upstream.mjs" "$up_port" >"$tmp/upstream.log" 2>&1 &
pids+=($!)
mkdir -p "$tmp/data"
PGLITE_DIR="$tmp/data/db" \
VAULT_MASTER_KEY="$(openssl rand -base64 32)" \
BETTER_AUTH_SECRET="$(openssl rand -base64 32)" \
ALLOW_PRIVATE_UPSTREAMS=1 \
BETTER_AUTH_URL="$base" \
  pnpm --dir "$root/app" exec next dev --port "$app_port" >"$tmp/app.log" 2>&1 &
pids+=($!)
set +m

curl -s --retry 90 --retry-connrefused --retry-delay 1 -o /dev/null "$base/sign-in" || { echo "FAIL the app did not start"; cat "$tmp/app.log"; exit 1; }
curl -s --retry 20 --retry-connrefused --retry-delay 1 -o /dev/null "$upstream/key-header" || { echo "FAIL the test upstream did not start"; exit 1; }

# --- helpers; every response is also written to a file we search for secrets at the end ---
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
lib="$(body "$(call "$tmp/a" POST "$api/workspaces/$ws/servers" '{"name":"Library"}')" | jq -r .id)"

# Credentials that must never leak. Unique per run so a match cannot be a coincidence.
P_HEADER="PLANTED-HEADER-$run_id"
P_QUERY="PLANTED-QUERY-$run_id"
P_BEARER="PLANTED-BEARER-$run_id"
P_USER="planted-user-$run_id"
P_PASS="PLANTED-PASS-$run_id"

# =============================== M3-D2: each auth type, against an API that needs it ===============================
# The test upstream wants fixed credentials, so first prove each works with the RIGHT ones...
mk_secret() { call "$tmp/a" POST "$api/workspaces/$ws/secrets" "$2" >/dev/null; }
mk_secret hdr '{"name":"right-header","secret":{"type":"apiKey","name":"X-Api-Key","in":"header","value":"header-key-12345"}}'
mk_secret qry '{"name":"right-query","secret":{"type":"apiKey","name":"api_key","in":"query","value":"query-key-12345"}}'
mk_secret bea '{"name":"right-bearer","secret":{"type":"bearer","token":"bearer-token-12345"}}'
mk_secret bas '{"name":"right-basic","secret":{"type":"basic","username":"tester","password":"basic-pass-12345"}}'

rest_tool() { # rest_tool <name> <path> <authRef> -> JSON
  jq -n --arg name "$1" --arg path "$2" --arg auth "$3" --arg base "$upstream" '{
    name: $name,
    description: "Calls the test upstream and returns its JSON answer to the caller.",
    inputSchema: {type: "object", properties: {}},
    executionType: "rest",
    authRef: (if $auth == "" then null else $auth end),
    source: {kind: "rest", method: "get", path: $path, serverUrl: $base, parameters: [], bodyProperty: null, bodyContentType: null}
  }'
}
new_tool() { body "$(call "$tmp/a" POST "$api/servers/$srv/tools" "$(rest_tool "$1" "$2" "$3")")" | jq -r .id; }
call_tool() { call "$tmp/a" POST "$api/tools/$1/call" '{"arguments":{}}'; }

for spec in "header /key-header right-header" "query /key-query right-query" "bearer /bearer right-bearer" "basic /basic right-basic"; do
  set -- $spec
  id="$(new_tool "auth_$1" "$2" "secret:$3")"
  r="$(call_tool "$id")"
  check "M3-D2 $1 credential: the API accepts it" 200 "$(body "$r" | jq -r .status)"
  noauth="$(new_tool "noauth_$1" "$2" "")"
  check "M3-D2 $1 route without a secret: the API refuses it" 401 "$(body "$(call_tool "$noauth")" | jq -r .status)"
done
# ...and that a WRONG credential is refused, so the secret is what makes it work.
call "$tmp/a" PUT "$api/workspaces/$ws/secrets/right-bearer" '{"secret":{"type":"bearer","token":"definitely-the-wrong-token"}}' >/dev/null
id="$(new_tool "auth_wrong" "/bearer" "secret:right-bearer")"
check "M3-D2 a wrong bearer token is refused by the API" 401 "$(body "$(call_tool "$id")" | jq -r .status)"

# =============================== M3-D3: nothing but the vault holds a credential ===============================
mk_secret p1 "$(jq -n --arg v "$P_HEADER" '{name:"planted-header",secret:{type:"apiKey",name:"X-Api-Key",in:"header",value:$v}}')"
mk_secret p2 "$(jq -n --arg v "$P_QUERY" '{name:"planted-query",secret:{type:"apiKey",name:"api_key",in:"query",value:$v}}')"
mk_secret p3 "$(jq -n --arg v "$P_BEARER" '{name:"planted-bearer",secret:{type:"bearer",token:$v}}')"
mk_secret p4 "$(jq -n --arg u "$P_USER" --arg p "$P_PASS" '{name:"planted-basic",secret:{type:"basic",username:$u,password:$p}}')"

# /echo hands every header and the full URL straight back, which tries to trick us into leaking them.
for s in planted-header planted-query planted-bearer planted-basic; do
  id="$(new_tool "echo_$s" "/echo" "secret:$s")"
  r="$(call_tool "$id")"
  check "M3-D3 echo through $s: the reply was scrubbed" "true" "$(body "$r" | jq '(.body | contains("[redacted]")) or (.requestUrl | contains("redacted"))')"
done

# Read everything back through every listing an API client could use.
call "$tmp/a" GET "$api/workspaces/$ws/secrets" >/dev/null
call "$tmp/a" GET "$api/servers/$srv/tools" >/dev/null
call "$tmp/a" GET "$api/workspaces/$ws/tools" >/dev/null
call "$tmp/a" GET "$api/servers/$srv/tools/removed" >/dev/null
for t in $(body "$(call "$tmp/a" GET "$api/servers/$srv/tools")" | jq -r '.[].id'); do
  call "$tmp/a" GET "$api/tools/$t" >/dev/null
  call "$tmp/a" GET "$api/tools/$t/versions" >/dev/null
done
check "M3-D3 the secrets list shows names and types, not values" "false" \
  "$(body "$(call "$tmp/a" GET "$api/workspaces/$ws/secrets")" | jq 'any(.[]; has("secret") or has("value") or has("ciphertext") or has("token") or has("password"))')"

leaks=0
for secret in "$P_HEADER" "$P_QUERY" "$P_BEARER" "$P_USER" "$P_PASS" "$(printf '%s:%s' "$P_USER" "$P_PASS" | base64)"; do
  grep -qF -- "$secret" "$tmp/responses.log" && { echo "     found in API responses: $secret"; leaks=1; }
  grep -qF -- "$secret" "$tmp/app.log" && { echo "     found in the app log: $secret"; leaks=1; }
done
check "M3-D3 no planted secret appears in any API response or in the app log" 0 "$leaks"
check "M3-D3 the search covered a real amount of output" "true" "$([ "$(wc -c <"$tmp/responses.log")" -gt 2000 ] && echo true || echo false)"

# =============================== M3-D1: build and edit without writing code ===============================
# The calls the builder form makes: create a blank tool, edit its fields, copy from the library, remove, restore.
b="$(body "$(call "$tmp/a" POST "$api/servers/$srv/tools" "$(rest_tool get_order /orders/x "" | jq '.description="Fetch one order by id."')")")"
tool="$(echo "$b" | jq -r .id)"
check "M3-D1 a tool built from fields is saved at version 1" 1 "$(echo "$b" | jq .version)"
edited="$(rest_tool get_order_v2 "/orders/{orderId}" "secret:right-header" | jq '
  .description = "Fetch one order, with its line items and status."
  | .inputSchema = {type:"object", properties:{orderId:{type:"string",description:"The order id."}}, required:["orderId"]}
  | .source.parameters = [{name:"orderId", in:"path"}]')"
r="$(call "$tmp/a" PUT "$api/tools/$tool" "$edited")"
check "M3-D1 editing name, request, auth and inputs works" 2 "$(body "$r" | jq .version)"

lt="$(body "$(call "$tmp/a" POST "$api/servers/$lib/tools" "$(rest_tool lib_tool /bearer "")")" | jq -r .id)"
check "M3-D1 the library lists tools from the workspace's servers" "true" \
  "$(body "$(call "$tmp/a" GET "$api/workspaces/$ws/tools")" | jq --arg id "$lt" 'any(.[]; .tool.id == $id and .server.name == "Library")')"
r="$(call "$tmp/a" POST "$api/servers/$srv/tools/copy" "{\"fromToolId\":\"$lt\"}")"
check "M3-D1 dragging a library tool onto the server copies it" 201 "$(code "$r")"
check "M3-D1 the copy is a separate tool with its own history" 1 "$(body "$r" | jq .version)"
check "M3-D1 copying the same name again is refused" 409 "$(code "$(call "$tmp/a" POST "$api/servers/$srv/tools/copy" "{\"fromToolId\":\"$lt\"}")")"
check "M3-D1 ...but works with a new name" 201 "$(code "$(call "$tmp/a" POST "$api/servers/$srv/tools/copy" "{\"fromToolId\":\"$lt\",\"name\":\"lib_tool_copy\"}")")"

call "$tmp/a" DELETE "$api/tools/$tool" >/dev/null
check "M3-D1 a removed tool leaves the server's list" "false" \
  "$(body "$(call "$tmp/a" GET "$api/servers/$srv/tools")" | jq --arg id "$tool" 'any(.[]; .id == $id)')"
check "M3-D1 ...and appears under removed tools" "true" \
  "$(body "$(call "$tmp/a" GET "$api/servers/$srv/tools/removed")" | jq --arg id "$tool" 'any(.[]; .id == $id)')"
check "M3-D1 a removed tool cannot be called" 409 "$(code "$(call_tool "$tool")")"
check "M3-D1 restore brings it back" 200 "$(code "$(call "$tmp/a" POST "$api/tools/$tool/restore")")"

# =============================== M3-D4: versions and reverts ===============================
r="$(call "$tmp/a" POST "$api/tools/$tool/revert" '{"version":1}')"
check "M3-D4 reverting to v1 adds v3 (history is never rewritten)" 3 "$(body "$r" | jq .version)"
check "M3-D4 v3 has v1's content" "get_order" "$(body "$r" | jq -r .definition.name)"
check "M3-D4 the history still lists every version" "3 2 1" \
  "$(body "$(call "$tmp/a" GET "$api/tools/$tool/versions")" | jq -r '[.[].version] | map(tostring) | join(" ")')"
check "M3-D4 an old version is unchanged" "get_order_v2" "$(body "$(call "$tmp/a" GET "$api/tools/$tool?version=2")" | jq -r .definition.name)"

# =============================== M3-T4: weak tools are flagged ===============================
weak="$(body "$(call "$tmp/a" POST "$api/servers/$srv/tools" "$(rest_tool op_x /x "" | jq '.description="Calls op_x."')")" | jq -r .warnings)"
check "M3-T4 a placeholder description and a throwaway name are flagged" "true" \
  "$(echo "$weak" | jq 'any(.[]; .code == "generic_description") and any(.[]; .code == "generic_name")')"
check "M3-T4 a well-made tool has no flags" 0 \
  "$(body "$(call "$tmp/a" GET "$api/tools/$tool")" | jq '.warnings | map(select(.code != "undescribed_inputs")) | length')"

# =============================== boundaries ===============================
check "M3 a stranger cannot list secrets" 404 "$(code "$(call "$tmp/b" GET "$api/workspaces/$ws/secrets")")"
check "M3 a stranger cannot create secrets" 404 "$(code "$(call "$tmp/b" POST "$api/workspaces/$ws/secrets" '{"name":"x","secret":{"type":"bearer","token":"stranger-token-1"}}')")"
check "M3 a stranger cannot call a tool" 404 "$(code "$(call "$tmp/b" POST "$api/tools/$tool/call" '{"arguments":{}}')")"
check "M3 a stranger cannot revert" 404 "$(code "$(call "$tmp/b" POST "$api/tools/$tool/revert" '{"version":1}')")"
check "M3 a stranger cannot remove" 404 "$(code "$(call "$tmp/b" DELETE "$api/tools/$tool")")"
check "M3 a stranger cannot read the library" 404 "$(code "$(call "$tmp/b" GET "$api/workspaces/$ws/tools")")"
check "M3 a secret in use cannot be deleted" 409 "$(code "$(call "$tmp/a" DELETE "$api/workspaces/$ws/secrets/right-header")")"
check "M3 a tool cannot point at a secret that does not exist" 400 \
  "$(code "$(call "$tmp/a" POST "$api/servers/$srv/tools" "$(rest_tool bad_ref /x secret:nope)")")"
check "M3 a secret with a line break in it is refused" 400 \
  "$(code "$(call "$tmp/a" POST "$api/workspaces/$ws/secrets" '{"name":"bad","secret":{"type":"bearer","token":"abcdefgh\r\nX-Evil: 1"}}')")"
check "M3 a body that is not JSON-typed is refused" 415 \
  "$(curl -s -o /dev/null -w '%{http_code}' -b "$tmp/a" -X POST "$api/workspaces/$ws/secrets" -H 'Content-Type: text/plain' -d '{"name":"x"}')"

# =============================== M3-D3 (continued): the database files on disk ===============================
for pid in "${pids[@]}"; do kill -- "-$pid" 2>/dev/null || kill "$pid" 2>/dev/null || true; done
pids=()
wait 2>/dev/null
disk_leaks=0
for secret in "$P_HEADER" "$P_QUERY" "$P_BEARER" "$P_USER" "$P_PASS" "$(printf '%s:%s' "$P_USER" "$P_PASS" | base64)"; do
  if grep -rqF -- "$secret" "$tmp/data"; then echo "     found in the database files on disk: $secret"; disk_leaks=1; fi
done
check "M3-D3 no planted secret appears in the database files on disk" 0 "$disk_leaks"
check "M3-D3 the on-disk search looked at real data" "true" "$([ "$(find "$tmp/data" -type f | wc -l | tr -d ' ')" -gt 3 ] && echo true || echo false)"
check "M3-D3 the encrypted value IS stored (the vault works)" "true" "$(grep -rqF 'planted-bearer' "$tmp/data" && echo true || echo false)"

[ "$fail" -eq 0 ] && echo "PASS: M3 walkthrough"
exit "$fail"

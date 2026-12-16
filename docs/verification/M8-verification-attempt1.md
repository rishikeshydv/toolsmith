# M8 verification, attempt 1

Verifier: independent (did not build M8). Worktree `m0-decisions`, branch `mvp`, commit fd6ee4f. No source or test file was changed. Evidence tags: **RAN** (executed and observed), **SOURCE** (read the code only), **INFERRED**.

## Verdict

**M8 is not yet verified: D3 and D6 have findings; D1, D2, D4, D5 hold with minor deviations.** No finding lets a hostile upstream reach a private address, hang the app or leak the vault credential in its raw or base64 form. Two defects are worth fixing before sign-off (B1, B2); the rest are low.

| Check | Verdict | Basis |
| --- | --- | --- |
| M8-D1 import matches upstream; stdio/unreachable refused, nothing saved | PASS with one deviation (B4: descriptions cut at 1,024 characters silently) | RAN |
| M8-D2 callable from playground, Try Chat, published endpoint; errors returned; credential in no result/log/trace/export | PASS | RAN |
| M8-D3 hostile upstream cannot hang, reach private address, or leak credential | PASS for SSRF, size, time, redirect, raw/base64 echo. Limitation: transformed echoes leak (L1) | RAN |
| M8-D4 refresh makes suggestions only; suggested cannot be published or run | PASS (B3 is a fail-safe import defect, not a refresh defect) | RAN |
| M8-D5 export forwards mcp tool, holds no credential | PASS | RAN |
| M8-D6 M2, M3, M5, M6, M7 still pass; drafted tool stays a suggestion | Existing tests PASS; draft stays a suggestion PASS; draft credential guard has a gap (B2) | RAN (unit tests), M5 and M6 walkthrough scripts could not be run |

## What I ran

- `pnpm --dir app exec vitest run tests/m8-*.test.ts`: 4 files, 77 tests passed.
- Full `vitest run`: 39 files passed, 1 skipped (m7-real-model, needs an API key); 620 tests passed, 1 skipped. This covers the M2, M3, M5, M6 and M7 test files.
- `scripts/test_M8_walkthrough.sh 3780 4780 8790 8781 8782`: every check ok, ends `PASS: M8 walkthrough`. It uses Toolsmith's own Go gateway as a real standards-based MCP upstream, a real MCP client, refresh, publish hold, and an exported project installed with `npm install`.
- My own attacks, in a scratch folder outside the repo (`/tmp/m8v`): a hand-written hostile MCP server (JSON-RPC by hand, not the SDK), two real app instances on ports 3781 (private addresses allowed, to test hostile replies) and 3783 (private addresses blocked, to test SSRF), the real gateway on 8795, a stand-in model on 4782, and a real MCP client binary built from `gateway/cmd/mcpclient`.
- Real third-party server: `https://mcp.deepwiki.com/mcp` (no credential, read-only). Reached it, listed 3 tools, imported them, called `read_wiki_structure` (HTTP 200, real content), refreshed (3 unchanged). I fetched the same `tools/list` directly and compared: names, descriptions and input schemas are identical for all 3 tools.

## Findings by area (all RAN unless stated)

**Import (D1).** Preview lists tools and saves nothing; import all or a subset (`tools: [...]`); unknown name in `tools` gives 400. A HTML page, a 404, a non-JSON-RPC 200, a redirect, a closed port, `npx some-server`, `python server.py`, `ftp://`, `file://`, `javascript:` are all refused with 4xx/5xx codes and nothing saved. Malformed tool lists: a tool with no name, numeric name, `__proto__`, newline in name, 300-character name, empty name, null/array/string schema, schema with a bogus type, a schema nested 1,200 levels, a 60,000-property schema (over 1 MB), a `$ref` to another host, and a self-`$ref` are each skipped with a reason while the other tools in the same list import. A 300-level nested schema imports and validates call arguments correctly. Two tools with the same name: the second is skipped ("already exists"). 5,000 tools (cap) import in 2.4 s with the warning "more tools than imported at once".

**SSRF (D3), app with private addresses blocked.** All refused with `blocked_address`: `127.0.0.1`, `localhost`, `[::1]`, `0.0.0.0`, `0x7f000001`, `2130706433`, `127.1`, `0177.0.0.1`, `[::ffff:127.0.0.1]`, `[::ffff:7f00:1]`, `[::127.0.0.1]`, `[0:0:0:0:0:ffff:7f00:1]`, `169.254.169.254`, `[fd00:ec2::254]`, `10.x`, `192.168.x`, `172.16.x`, `100.64.x`, `[64:ff9b::7f00:1]`. DNS-name cases `127.0.0.1.nip.io` and `localtest.me` (public names that resolve to loopback) are also refused, which shows the check happens when the connection is made, not on the name. A redirect (302 and 307 to `169.254.169.254` and to loopback) is never followed, at import, at list and at call time (including a redirect that starts after a good `initialize`). A tool saved with a private address through the plain tool-edit API is blocked when called. A stranger cannot make Toolsmith call out: all three routes return 404 and my hostile server saw 0 requests. Anonymous gets 401. Naming another workspace's secret gives 404.

**Hostile replies (D3).** Reply streaming 300 MB: `upstream_too_large` after 23 ms. List streaming 400 MB: `upstream_too_large` after 112 ms. A list that never ends (open body, one object every 200 ms): `upstream_timeout` at 30 s. Endless pages (one tool per page forever): `upstream_timeout` at 30 s. Headers that never arrive (70 s): `upstream_timeout` at 30 s. A call that takes 60 s: `upstream_timeout` at 30 s. 20 hung imports at once: the app still answered other requests in 9-10 ms, and all 20 ended at 30 s. `isError: true` replies and JSON-RPC error replies come back as error results (`ok:false`, "the upstream reported an error: ..."), not as a Toolsmith failure. Image/resource content is replaced with `[image content omitted]`. `structuredContent` is returned when there is no text.

**Credentials (D2, D3).** Bearer, basic and header API-key secrets arrive as `Authorization: Bearer ...`, `Authorization: Basic ...` and the named header on `initialize`, `tools/list` and `tools/call` (confirmed in the upstream's own log). The playground answer shows the header as `[redacted]`. A query-string API-key secret is refused (`unsupported_secret`). A credential in the address is refused: `user:pw@`, `?api_key=`, `?token=`, `?access_token=`, `?key=sk-ant-...`, `?sig=<base64>` (400 `credential_in_url`); the same checks apply to the tool-edit API. An upstream that echoes the token raw, upper-case, lower-case, base64 (padded, unpadded, url-safe), URL-encoded, inside the raw header dump, inside an error, inside a JSON-RPC error and inside `structuredContent` is scrubbed to `[redacted]` in the playground, in Try Chat (answer and the stored chat run), and through the real gateway endpoint. The vault token appears in no app log, no gateway log, no stored row I searched (the PGlite directory), no export. `grep` of the exported zip and folder for the token: nothing; `secrets.json` holds only the variable name `TS_SECRET_BT_TOKEN`.

**Refresh (D4).** Local rename and a local description edit are not seen as upstream changes (unchanged 3). An upstream change arrives as a pending update beside the live tool (the live tool keeps its old description and the person's name); a new tool arrives suggested; a dropped tool is reported in `removed` and kept; publishing is held (409 `suggestions_pending`, "2 suggested tools are waiting") while either waits; a suggested tool returns 409 `suggested_tool` when run; a second refresh does not duplicate the proposal (`waiting: 2`); accept makes a new version of the same tool; revert to version 1 works; reject of a new tool and of a change is remembered across refreshes; an upstream that goes back to the old text clears nothing wrongly; a name clash with a local REST tool is skipped with a reason; a tool a person removed stays removed; refresh of an address with nothing imported gives 400 `nothing_to_refresh`. Four simultaneous imports of one server: one created 3 tools, the other three created 0, no duplicates, no 500. Calling a dropped tool against a lenient upstream (my hostile server answers any name) succeeds, because Toolsmith relies on the upstream to refuse; against the real gateway it fails with the upstream's message (walkthrough). SOURCE: nothing in Toolsmith itself marks a dropped tool at call time.

**Published endpoint and Try Chat (D2).** Through the real gateway with a real MCP client: list shows all tools; `echo`, `whoami`, `fail`, `rpcerr`, `image`, `struct`, `huge` all return the expected content or error text, credential scrubbed. Try Chat (stand-in model) called `whoami`, `echo` and `fail` and shows the trace and scrubbed answers.

**Export (D5).** The README names the upstream address and `TS_SECRET_BT_TOKEN`. After `npm install`, the exported project forwards `whoami` (scrubbed the same way) and refuses with "set the environment variable TS_SECRET_BT_TOKEN" when the variable is missing. A 300 MB reply gives "could not reach the upstream", which is a less clear message than the app's "reply is larger than the limit" (cosmetic). Walkthrough also ran the exported project against the real gateway and got the same answer as the playground.

**Score (T5).** `https` + credential: 100 A. `http://example.com` + credential: 50 F "sends its credential over plain http" with the checklist link; without a credential: "calls its service over plain http"; `http://10.1.2.3`: 50 F; `http://localhost`, `http://[::1]`, `*.localhost`: no penalty (intended). A credential-looking string in an mcp tool's description: 50, `credential-management`. Bug B1 below.

**Draft from pasted text (T6).** Off by default: 400 `suggestions_off` and the model got 0 calls. On: a good draft saved as a `rest` tool, `authRef: null`, suggested; run before accept gives 409; publish before accept gives 409; accept then publish works. Hostile model answers rejected by the fixed checks: userinfo in the URL, method TRACE, non-identifier name, a body on GET, `file://`, non-JSON answer, duplicate name (409, not overwritten). Extra keys in the answer (`authRef`, `executionType: python`, `source`, `code`) are ignored: stored tool is `rest` with no credential. A query string in the model's URL is dropped. Pasted text that holds a token-shaped credential (`Authorization: Bearer <20+ chars>`, `sk-ant-...`, `ghp_...`, a private-key block) is refused before the model is called. See B2 for what is not caught.

## Bugs

### B1 (medium): a plain-http upstream on a hostname starting with `127.` is scored as safe
- Repro: app running; create an mcp tool with `upstreamUrl: "http://127.attacker.com/mcp"` and `authRef: "secret:bt"` (`POST /api/v1/servers/{id}/tools`), then `GET /api/v1/servers/{id}/security-score`. Result: score 100, grade A, no finding. The same tool with `http://example.com/mcp` scores 50 F "sends its credential over plain http".
- Cause (SOURCE): `app/src/shared/security-score.ts` `isLoopback` uses `/^127\./.test(h)` on the hostname, so any hostname that begins with `127.` counts as loopback. The call-time guard checks resolved addresses, so `127.attacker.com` (resolving to a public address) is allowed and the credential travels over plain http while the score says A. Likely also affects REST tools (same function; I only ran it with mcp tools).
- Fix idea: treat only an IP-literal in 127.0.0.0/8 (use `net.isIP`) plus `localhost`, `::1`, `*.localhost`.

### B2 (medium): the "text that looks like a credential is never sent" guard misses common curl forms
- Repro: workspace with suggestions on; `POST /api/v1/servers/{id}/imports/text` with `{"text":"curl 'https://api.example.com/pets?api_key=abcdefghijklmnop123456'"}`, or `-u admin:supersecretpassword`, or `-H 'X-API-Key: abcdefghijklmnop123456'`, or `-H 'x-api-key: ZGVhZGJlZWZkZWFkYmVlZmRlYWRiZWVm'`, or `-d 'password=hunter2hunter2hunter2'`, or `?access_token=abcdefghijkl123456`, or `Authorization: Basic YWxpY2U6...`, or `AWS_SECRET_ACCESS_KEY=wJalr...`, or `https://user:pass1234@api.example.com/pets`. None is refused; each was sent to the model (my stand-in model's log contains the strings; my stand-in answered a duplicate name, hence the 409 `name_taken`, but the model had already received the text).
- Cause (SOURCE): `draft-service.ts` uses `containsCredential` (`security-score.ts` `SECRET_PATTERNS`), which only knows token shapes (`sk-ant-`, `ghp_`, `AKIA`, JWT, `Bearer <20+>`, quoted `password: "..."`) and not unquoted header, query, basic-auth or `user:pass@` forms, which are exactly what a pasted curl contains.
- Related (low): the model's own output is not scanned for credentials: a hostile or confused model answer with `sk-ant-...` in the description or a parameter description is saved as a suggested tool (the score would flag it). Also `url` paths with `../..` are saved as given (same host only).

### B3 (low, fails safe): an upstream tool named `constructor`, `toString`, `valueOf`, `hasOwnProperty` or `isPrototypeOf` imports as a suggested tool
- Repro: upstream lists tools with those names plus a normal one; `POST /api/v1/servers/{id}/imports/mcp`. Result: the normal tool is live; the five are `suggestion: {note:null}`, 409 `suggested_tool` when run, and publish returns 409 "5 suggested tools are waiting".
- Cause (SOURCE): `services.ts` `importTools` does `suggestions[definition.name]` on a plain `{}`; for those names it finds `Object.prototype` members and treats them as suggestion marks. `importFromUpstream` passes `{}`.
- Effect: not a security hole (it blocks rather than exposes), but the tools do not come in as the upstream listed them until a person accepts each. Fix: look up with `Object.hasOwn` or use a `Map`.

### B4 (low): descriptions over 1,024 characters are cut with no warning
- Repro: upstream tool with a 1,500,000-character description; import. Stored description is 1,024 characters; import report `warnings: []`, `skipped: []`. Control characters (such as U+202E) are replaced with `?`. Documented in the handoff, but D1 says descriptions must match what the server lists, and the person is not told when a description was cut.

### B5 (cosmetic): error text for a 200 text/html reply says "HTTP -1"
- `POST .../imports/mcp/list` with an address that answers 200 `text/html`: message "the address answered with HTTP -1". Should say it answered but not as an MCP server.

### B6 (trivial): `secret: 5` (non-string) is ignored and the import proceeds without a credential rather than being refused.

## Limitations to know (not counted as bugs)

- **L1:** the credential scrubber covers the raw value, the full header value, and base64 (padded, unpadded, url-safe) of each. A hostile upstream that transforms the credential before echoing it (hex, reversed, letter-spaced, with a zero-width character inside) gets it back to the caller unscrubbed (RAN, in the playground, through the gateway, and in the export). The upstream already holds the credential, so this only matters if the person calling a tool should not see it; REST tools have the same property (not re-run here).
- **L2:** a basic-auth username shorter than 8 characters is not scrubbed (needles under 8 characters are dropped). A username is not normally secret.
- **L3:** MCP tool names with dots or other characters outside `[A-Za-z0-9_-]{1,64}` (for example `github.search`) are skipped with a reason, as with the tool-name rule elsewhere in Toolsmith. Real servers that use dotted names will import in part.
- **L4:** a dropped upstream tool only fails if the upstream itself rejects the name (handoff item 4).
- **L5:** a `#fragment` with a credential in the upstream address is accepted (it is never sent to the server).

## Not checked

- M5 and M6 walkthrough scripts (and M2, M3, M7 scripts): `test_M5_walkthrough.sh` starts `next dev` in the default build folder and exits with "Another next dev server is already running" because another dev server owns port 3000 and `.next` in this worktree; I was told to leave that server alone. The corresponding unit tests (m5-publish, m6-export-score, m6-python-files-sent, m7-suggestions and others) pass in the full run.
- The campaign agent's MCP server (no address given).
- The suggestion step with a real model; I used a stand-in model that returns a fixed answer, so how a real model reacts to prompt injection in pasted text is untested (the fixed validation after the model was tested).
- A real stdio-only server (refusal is by address shape and by what the address answers; a stdio server has no address).
- Postgres, the Linux sandbox, the browser UI (I only grepped the panel: descriptions are rendered as text, no `dangerouslySetInnerHTML`).
- Accept all with a mix of pending updates; refresh of an upstream with more than 5,000 tools beyond the cap (INFERRED risk: tools past the cap may be reported as removed, but this needs more than 5,000 stored tools, which the import cap prevents).

## Cleanup

All processes I started were stopped; `app/tsconfig.json` was restored from a copy taken before the run (git shows no changes from me). Scratch files are in `/tmp/m8v`. The untracked files `M7-verification-attempt1.md` and `M9-verification-attempt1.md` in `docs/verification` are not mine.

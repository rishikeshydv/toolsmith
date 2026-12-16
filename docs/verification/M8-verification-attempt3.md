# M8 verification, attempt 3

Verifier: independent (did not build or fix anything). Worktree `m0-decisions`, branch `mvp`, commit 78a08fa. No source or test file was changed, nothing committed. Evidence tags: **RAN** (executed and observed), **SOURCE** (read the code only), **INFERRED**.

## Verdict

**M8 can be signed off on its Done-when list (D1 to D6).** Every D-check held when run over the real HTTP API, `make test` is green, and the M1 to M6 walkthroughs still pass. The attempt-2 defect B8 is fixed. B2 and B7 are improved but not closed: the pasted-text credential guard is a best-effort filter, and I measured it honestly at about 76% of credential-bearing texts caught and about 11% of ordinary documentation wrongly blocked. A new smaller defect (B9) shows the guard does not work the same way on the model's answer as on the pasted text. None of these breaks a D-check (the guard is not itself a D-item, and vault credentials were never at risk), but the owner should decide knowingly whether to accept them or fix B9 and the cheap B2 misses first.

| Check | Verdict | Basis |
| --- | --- | --- |
| M8-D1 import matches upstream; stdio, non-MCP, unreachable refused, nothing saved | PASS | RAN: M8 walkthrough (42 ok), hostile-server list cases (HTML, 404, non-JSON-RPC, redirects refused, nothing saved). Real public server not re-run this round (attempt 2 did) |
| M8-D2 callable from playground, Try Chat, published endpoint; credential in no result/log/trace/export | PASS (L1 stands) | RAN: walkthrough (real gateway, real MCP client, export installed with npm); Try Chat through a stand-in model (answer and stored run held no raw token) |
| M8-D3 hostile upstream cannot hang, reach private address, leak credential | PASS (L1 stands) | RAN: every hostile-reply case re-run now (below) |
| M8-D4 refresh makes suggestions only; suggested cannot be published or run | PASS | RAN: B8 scenarios S1 to S6, 409 `suggested_tool`, 409 `suggestions_pending` |
| M8-D5 export forwards mcp tool, holds no credential | PASS | RAN: walkthrough, `npm install`, same answers as playground |
| M8-D6 M2, M3, M5, M6, M7 still pass; drafted REST tool stays a suggestion | PASS (M7 real-model script not run) | RAN: `make test`; M1, M2, M3, M4, M5, M6 walkthroughs; drafted tool run and publish held, then accepted and published |

## What I ran

- `make test`: Go gateway ok; app `Test Files 39 passed | 1 skipped, Tests 633 passed | 1 skipped`; importer 258 passed; sandbox 80 passed, 6 skipped. Exit 0.
- Walkthroughs on my own ports, one separate Next build folder each (`NEXT_DIST_DIR=.next-verify-...`), the dev server on 3000 untouched (still answering 200): M8 (3790 4790 8790 8791 8792) `PASS`, 42 ok; M3 `PASS` 46 ok; M5 `PASS` 54 ok; M6 `PASS` 54 ok; M4 `PASS` 51 ok. M1 and M2 walked against my own app on 3796 with my own importer on 8786: both `PASS`. Only `test_M8_walkthrough.sh` sets `NEXT_DIST_DIR` itself; for the others I exported it before calling. M7 (`test_M7_real_model.sh`) needs a real model key and was not run; the M7 behaviour (drafts as suggestions) was exercised below with a stand-in model.
- My own stack in `/tmp/m8v3` (outside the repo): app on 3781 (private addresses allowed), app on 3785 with a stand-in model on 4782, my stateful MCP upstream on 4781, then the attempt-1 hostile MCP server on 4781.

## B8: refresh proposal reverting name or credential (FIXED, RAN)

`/tmp/m8v3/b8.sh` against the stateful upstream with three vault secrets (`up-token`, `other-token`, `third-token`). Tool lines are `[name, authRef, version, ...]`.

- **S1** a person renames `echo` to `my_echo`, switches to `other-token`, edits the description; upstream changes the description; refresh reports `changed: [echo]`, live tool unchanged with a waiting proposal. Accept: `my_echo / other-token`, description is the upstream's new text, version 3. PASS.
- **S2** (the attempt-2 failing case) proposal waiting, then the person renames again and switches credential, then accepts: `renamed_again / third-token` kept, new description applied. PASS.
- **S3** proposal waiting, revert to version 1, then accept: tool is `echo / up-token` (the current name and credential, not the ones at proposal time) with the new description. PASS. (A revert still does not clear a waiting proposal; accept is now harmless. Unchanged from attempt 2.)
- **S4** accept-all with two tools each renamed and re-credentialed after the proposals were made: `accepted 2, remaining 0`; `echo_final / other-token` and `who_final / third-token`, both with upstream text. PASS.
- **S5** name collision: proposal waiting, person renames the tool, a REST tool takes the old name (201), accept-all: `accepted 1, remaining 0`, no `name_taken`. PASS (attempt 2 got `failed`).
- **S6** the upstream adds a brand new tool named like a locally renamed tool: refresh reports `skipped: [{item: "echo_moved", reason: "a tool with this name already exists on the server"}]`, `added: []`. Reported, not lost. Fine.
- **History** (`GET /tools/{id}/versions`): every step is its own version and each shows the name and credential that were live at that version; nothing was rewritten. For `echo`: 11 versions, names and credentials follow exactly what the person did (`echo/up-token`, `my_echo/other-token`, `renamed_again/third-token`, back to `echo/up-token` after the revert, `echo_final/other-token`, `echo_moved/other-token`). No version carries a stale name or credential.

## B2 and B7: the pasted-text credential guard (PARTLY FIXED, RAN)

Three corpora, each run two ways: straight through `requestHoldsCredential` (`/tmp/m8v3/scan.ts`) and over the real API, `POST /servers/{id}/imports/text` on the app with the stand-in model (`/tmp/m8v3/apiscan.sh`). A refused text gives 400 `credential_in_text`. The two ways agreed on every single text. The model log confirms a refused text never reaches the model (the request count equals the number of texts that were not refused).

| Corpus | Credential-bearing texts caught | Ordinary documentation wrongly blocked |
| --- | --- | --- |
| my 73 from attempt 2 (`texts.json`; 67 good texts survive in my file, attempt 2 reported 82) | 48 of 73 (66%); attempt 2: 26 of 73 | 8 of 67 (12%); attempt 2: 17 of 82 (21%) |
| 108 new texts: evasions (spacing, case, `%`-encoding, backslash line continuations, multi-line curl, YAML, JSON with single quotes, Python and JS snippets, env files, prose) and 88 normal API-doc snippets (`texts2.json`) | 85 of 108 (79%) | 4 of 88 (4.5%) |
| 47 more evasions and 99 placeholder-heavy documentation texts (`texts3.json`) | 40 of 47 (85%) | 16 of 99 (16%); 4 of those are ambiguous (`-u admin:admin`, the famous `aladdin:opensesame` Basic value, `X-API-Key: abcd1234`) |
| **Total** | **173 of 228 caught (76%), 55 missed** | **28 of 254 blocked (11%)** |

These corpora are my own and were partly written after seeing the guard's patterns, so the real-world catch rate is probably lower and the false-positive rate depends on what people paste. Treat them as a measurement of this guard, not a promise.

**Fixed since attempt 2 (RAN):** JSON bodies with double quotes (`{"password": "hunter2hunter2"}`, `"api_key"`, `"client_secret"`), `Cookie:` headers, `FOO_TOKEN=...`, `export GITHUB_TOKEN=...`, `SECRET_KEY=...`, `.netrc` entries, lower-case `authorization: bearer`, `Private-Token`, `Api-Token`, `X-Auth-Token` headers, `-u admin:pw`, `--user`, query names with `%3D`-free spelling, multi-line curl with backslashes when each header is on one line, `Authorization: ApiKey/Token/Digest/Basic ...`, token shapes (`ghp_`, `sk-ant-`, `AKIA`, JWTs, private-key blocks), and nearly all normal doc placeholders that attempt 2 listed (`curl -u user:pass`, `password: string`, `GET /items?key=created_at_desc`, `REPLACE_ME`, `INSERT_...`, `https://user:password@host` in the plain forms).

**Evasions that still get through (RAN, API confirmed):**

- A secret split across a line: `Authorization: Bearer \` + newline + token, `p\` + newline + `assword=...`, a zero-width character inside `Bearer`.
- Percent-encoded names: `?api%5Fkey=...`, `?api_key%3D...`, `?%61pi_key=...`.
- JSON written with single quotes (Python-style dict): `-d "{'password': 'hunter2hunter2'}"`, `{'api_key': ...}`, `{'token': ...}`.
- Bare YAML or config lines: `api_key: abcdefghijklmnop123456`, `token: abcdef...`, `credentials:\n  token: ...` (note `password: ...` and `secret: ...` are caught; `api_key:` and `token:` are not; the header-name rule needs `x-api-key`-style names).
- Code forms: `headers = {"X-API-Key": "..."}`, `{'Authorization': 'token ...'}`, `fetch(... 'x-api-key': '...')`, `auth=('bob', 'hunter2hunter2')`, `my_token = '...'`, `http -a bob:hunter2hunter2`.
- Lone `export TOKEN=...` (no `_TOKEN` suffix), `-ubob:hunter2hunter2` (no space), `sig=`/`refresh_token=`/`x-api-key=` in a query string, `Ocp-Apim-Subscription-Key:`, `api_key:` header.
- Prose: "The password is hunter2hunter2.", "Use the API key abcdefghijklmnop123456 in the header X-API-Key."
- Short or odd shapes: `Bearer short123`, `Cookie: sid=abc`, `-b 'sid=...'`, `--cookie`, bare base64, `sk_live_...`, `glpat-...`, `npm_...`, SendGrid, `-u admin`.

Several of these cannot be caught by any pattern (a bare string with no tell-tale shape). The ones worth fixing, in my view, because they are ordinary: bare YAML `api_key:` and `token:`, single-quoted JSON, `export TOKEN=`, percent-decoding the text before matching, and joining backslash-newline before matching.

**Still blocked although harmless (B7 residual, RAN):**

- Placeholders that start with a symbol, not a letter: `"password": "<password>"`, `"token": "<token>"`, `{"password": "$PASSWORD"}`, `{"client_secret": "{client_secret}"}`, `"password": "<your password>"`, `Cookie: session=<session-id>`. Cause (SOURCE): the JSON-body rule in `app/src/shared/security-score.ts` takes any `[^"]{4,}` value, so the placeholder check, which only skips values starting with `your`, `xxx`, `example`, `replace` and similar, never sees the `<`, `$`, `{`. (Attempt 2 reported `"password":"<password>"` as passing; it now blocks. This is a regression introduced by the new JSON rule.)
- The older, placeholder-blind patterns: `Authorization: Bearer YOUR_API_KEY_HERE_PLEASE`, `Bearer your-access-token-here`, `Bearer xxxxxxxxxxxxxxxxxxxxxxxx` (the `\bBearer\s+[A-Za-z0-9._~+/=-]{20,}` token-shape pattern in `containsCredential`), `export API_KEY="your-api-key"` (the quoted `api_key=` pattern), `Authorization: Bearer access_token_value_goes_here`.
- `password: required, min 8 characters`, `password=required`, `password=hunter2` (a toy value), `Authorization: Basic base64(user:pass)`, `export OPENAI_API_KEY=sk-...`, `password: !secret db_password`, `?key=2024-q3-revenue-report`.

A blocked text is a clean 400 with a clear message ("remove it (credentials belong in the vault)"), so this is an annoyance, not a data problem.

## B9 (new, low to medium): the model-output scan does not apply the JSON-body rule

The handoff says the matcher "is also applied to everything in the model's answer". It is applied, but to `JSON.stringify(raw)` (SOURCE: `app/src/server/draft-service.ts`, `buildDefinition`). Stringifying turns every `"` inside a field into `\"`, so the rule that looks for `"password"\s*:\s*"value"` can never match inside the answer.

Repro (RAN, `/tmp/m8v3/outscan.sh`): the stand-in model answers a valid draft whose `description` is `Lists pets. Note: curl -d '{"password":"hunter2hunter2"}' https://x.com`; `POST /servers/{id}/imports/text` with any clean text returns 200 and the suggested tool is saved with that description (confirmed by reading it back). Result by corpus, answers that hold a credential and were still saved: 31 of 73, 34 of 108, 10 of 47 (75 of 228 saved, 153 refused). The forms newly refused compared with attempt 2 are real (`password=hunter2hunter2` in a description, `X-API-Key: ...` in the assumptions note, `Bearer <24 chars>` in a parameter description, a password in the URL, `sk-ant-...`): all four attempt-2 cases that were saved are now refused (RAN, `draftout.sh`). A 40-character token in the URL path (`/v1/abcdef.../pets`) is still saved (no pattern can know it).

Why it is not worse: the pasted text goes through the same patterns first, so a model can only repeat a credential the person had already pasted past the filter, or invent one. A saved draft is a suggestion that cannot run or be published until a person accepts it (RAN again). Fix idea: scan each string field on its own, not the stringified object.

## Hostile upstream (D3), all attempt-1 cases not yet re-run, now re-run against the current code (RAN)

Attempt-1 hostile server on port 4781, app on 3781, scripts copied into `/tmp/m8v3/h`.

- **List:** HTML page, 404, non-JSON-RPC 200, 302, 307 and a redirect after a good `initialize` (`/redir-late`): refused (400 `not_an_mcp_server` or 502 `upstream_redirect`) in about 10 ms, nothing saved. A list body of 400 MB: `upstream_too_large` after 22 ms. An endless list body and endless pages: `upstream_timeout` at 30 s. 5,000 tools: imports (`more=true`). 22 malformed tools: 7 importable, the rest skipped with a reason (no name, `__proto__`, bad schema, `$ref` to another host, nesting over 1,500, over 1 MB). The "HTML says HTTP -1" wording (B5) is unchanged.
- **Call:** a 300 MB reply: `upstream_too_large` after 19 to 24 ms. A call that takes 60 s: `upstream_timeout` at 30 s. Slow headers for 70 s: `upstream_timeout` at 30 s. Redirect at start, 307 and after init: `upstream_redirect`. `isError: true` and JSON-RPC error replies come back as error results. Image and resource content becomes `[image content omitted]`. 20 endless lists at once: other requests still answered in 7 to 17 ms and all 20 ended at about 30 s.
- **Echoed credential** (bearer, basic and header API-key secrets, upstream echoes in the result, in `isError` text, in a JSON-RPC error and in `structuredContent`): the raw value, the full header value, upper case, URL-encoded and base64 forms came back `[redacted]` in the playground. The hex, reversed, letter-spaced and zero-width-inserted spellings are returned unscrubbed (also through Try Chat, RAN). This is limitation L1 of attempt 1, unchanged, and the upstream already holds the credential. A basic-auth username (`alice`) is not scrubbed (L2 as before). Also: base64 of the whole `Basic ...` header value is not scrubbed (a re-encoding of the encoded form).
- **Try Chat** (stand-in model, `d1.mjs`): `whoami`, `echo` and `fail` called; replies scrubbed; the stored run held neither the raw token nor `Bearer <token>`.
- The vault token is not in the exported project (walkthrough checks it, and `secrets.json` holds only the variable name).

## Accept and drafted tool (D6, RAN)

Draft from pasted text with the stand-in model: stored as `rest`, `authRef: null`, marked suggested. Run before accept: 409 `suggested_tool`. Publish before accept: 409 `suggestions_pending`. Accept-all with drafted tools in the list: `accepted 0, remaining 2` (drafted tools are left for a person). After a single accept: publish returns 201.

## Bugs

### B9 (low to medium, new): see above.

### B2 (medium to low, still open as a best-effort guard): misses listed above. Repro: `POST /api/v1/servers/{id}/imports/text` with `{"text":"api_key: abcdefghijklmnop123456"}` or `{"text":"curl -d \"{'password': 'hunter2hunter2'}\" https://x.com"}` or `{"text":"curl 'https://api.example.com/pets?api%5Fkey=abcdefghijklmnop123456'"}`. Expected 400 `credential_in_text`; got the text sent to the model.

### B7 (low, still open): ordinary placeholders blocked. Repro: same route with `{"text":"curl -d '{\"username\":\"<username>\",\"password\":\"<password>\"}' https://api.example.com/login"}`, or `{"text":"curl -H 'Authorization: Bearer YOUR_API_KEY_HERE_PLEASE' https://api.example.com/pets"}`, or `{"text":"password: required, min 8 characters"}`. Expected: sent to the model; got 400 `credential_in_text`.

### B4, B5 (low, unchanged, as declared in the handoff): an over-long description is cut to 1,024 characters with no warning; a 200 `text/html` answer says "HTTP -1".

## Limitations noted (not bugs)

L1 to L5 of attempt 1 stand (transformed credential echoes, short basic-auth usernames, dotted tool names, a dropped tool fails only if the upstream refuses, credential in `#fragment`); L6 (tool imported before migration 0008 with a local edit is misread on its first refresh) and L7 (a refresh uses the first stored tool's credential unless one is named) as in attempt 2, not re-run.

## Not checked

- A real model (Try Chat and drafting with a real key, prompt injection in pasted text); `test_M7_real_model.sh`; the M4 real-model script; the browser UI.
- The real public MCP server (DeepWiki) and the campaign agent's server were not re-run this round (attempt 2 covered DeepWiki).
- The gateway through a standalone MCP client against my hostile server (the gateway part of `d1.mjs` could not run: its client binary was not built here). The real gateway with a real MCP client is covered by the M8 walkthrough.
- Migration 0008 over an old database, listing deadline with slow pages, session `DELETE` against a stateful upstream: attempt 2 ran these; not re-run now. Postgres, the Linux sandbox.
- The `test_M0_*` scripts. The M7 walkthrough requires a key.
- One side effect to note: publishing in two of my checks (`acc.sh`, `d1.mjs`) returned an endpoint on the gateway at 8080, which belongs to the existing dev stack; I did not call it, and the gateway at 8080 only has a record to fetch from my app if someone does.

## Cleanup

All my processes (apps on 3781, 3785, 3796, upstream and hostile server on 4781, stand-in models on 4782, importer on 8786) were stopped; the dev server on 3000 was left alone and still answers. `next dev` rewrote `app/tsconfig.json` as always; I restored it with `git checkout -- app/tsconfig.json`; `git status` now shows only the untracked `docs/verification/M9-verification-attempt3.md`, which is not mine. My `.next-verify-*` folders were removed. Scratch files and scripts are in `/tmp/m8v3` (and `/tmp/m8v3/h`).

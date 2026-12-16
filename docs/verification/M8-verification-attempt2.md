# M8 verification, attempt 2

Verifier: independent (did not build or fix anything). Worktree `m0-decisions`, branch `mvp`, commit 40b5bfd. No source or test file was changed, nothing committed. Evidence tags: **RAN** (executed and observed), **SOURCE** (read the code only), **INFERRED**.

## Verdict

**M8 is not yet verified.** The attempt-1 bugs B1, B3 and B6 are fixed (RAN). B2 is only partly fixed: the new guard stops the exact forms I listed last time, but it still lets through many ordinary ways a credential is pasted (JSON bodies with `"password"`, `Cookie`, env-style `FOO_TOKEN=...`, a lower-case `bearer`, and more), and it also blocks normal API documentation (`curl -u user:pass`, `https://user:password@host`, `password: string, ...`). Refresh has one real defect worth fixing (a proposed change carries a stale name and credential, B8). Everything else in D1 to D5 held.

| Check | Verdict | Basis |
| --- | --- | --- |
| M8-D1 import matches upstream; stdio/unreachable refused, nothing saved | PASS (B4 and B5 unchanged, low) | RAN, incl. a real public server: identical names, descriptions and schemas |
| M8-D2 callable from playground, Try Chat, published endpoint; credential in no result/log/trace/export | PASS | RAN (walkthrough, 40 checks; my own stateful upstream); Try Chat not re-run (unit tests pass) |
| M8-D3 hostile upstream cannot hang, reach a private address, leak the credential | PASS on what I re-ran: SSRF refusals, 60 s list deadline, credential scrubbing in export | RAN; hostile-reply cases (size, redirect, echo) not re-run, covered by attempt 1 and unit tests |
| M8-D4 refresh makes suggestions only; suggested cannot be published or run | PASS with defect B8 (stale name and credential in a proposal) and L6, L7 | RAN |
| M8-D5 export forwards mcp tool, holds no credential | PASS | RAN (own server and the real public server) |
| M8-D6 earlier milestones still pass; drafted tool stays a suggestion | Unit tests PASS, drafted stays a suggestion PASS, draft credential guard has gaps and false blocks (B2 remains, B7) | RAN (M8 tests only; I did not re-run the full suite or the M5/M6 scripts) |

## What I ran

- `scripts/test_M8_walkthrough.sh 3780 4780 8780 8781 8782`: every check ok, ends `PASS: M8 walkthrough` (40 checks; real gateway as upstream, real MCP client, refresh, exported project installed with `npm install`).
- `pnpm exec vitest run tests/m8-*.test.ts`: 4 files, 83 tests passed.
- My own stack, scratch files in `/tmp/m8v2` (outside the repo): app on 3781 (private addresses allowed), app on 3785 with a stand-in model on 4782, app on 3786 with private addresses blocked, an app built from the code before migration 0008 (commit eef9a6c, `git archive` into `/tmp`) on 3783, then the current app on 3784 over the same database. A hand-written **stateful** MCP server on 4781 (hands out `mcp-session-id`, rejects calls without a live session, logs every request including DELETE, tool list changeable from outside, optional slow paging).
- Real public server `https://mcp.deepwiki.com/mcp` (no credential): reachable this time too.

## B1: loopback check (FIXED, RAN)

Real HTTP: `POST /servers/{id}/tools` with an mcp tool and `authRef: secret:bt`, then `GET security-score`.

| upstream address | score |
| --- | --- |
| `http://127.attacker.com/mcp` | 50 F (was 100 A) |
| `http://127.0.0.1.attacker.com/mcp`, `http://localhost.attacker.com/mcp`, `http://127-0-0-1.attacker.com/mcp`, `http://example.com/mcp` | 50 F |
| `http://127.0.0.1/mcp`, `http://127.1/mcp` (normalised by the URL parser), `http://2130706433/mcp`, `http://127.255.255.254/mcp`, `http://[::1]/mcp`, `http://localhost/mcp`, `http://x.localhost/mcp` | 100 A (intended: loopback) |
| `https://127.attacker.com/mcp` | 100 A (https) |
| `http://[::ffff:127.0.0.1]/mcp`, `http://localhost./mcp` | 50 F (fails safe, trivial) |

The same hostnames on REST tools behave the same (`http://127.attacker.com` 50 F with `external-service-authentication`; `http://127.0.0.1` 100 A).

## B2: draft credential guard (PARTLY FIXED, RAN)

Ran 73 inputs that hold a credential and 82 that should pass, first straight through `requestHoldsCredential`, then over the real API (`POST /servers/{id}/imports/text` on an app with a stand-in model; a refused text gives 400 `credential_in_text` and the model log stays empty for it). The API results matched the function results exactly. Scripts: `/tmp/m8v2/cred.ts`, `/tmp/m8v2/draftapi.sh`.

**Now refused (the attempt-1 list, all fixed):** `?api_key=...`, `-u admin:supersecretpassword`, `-H 'X-API-Key: ...'` and `--header`, `--data-urlencode 'password=hunter2hunter2'`, `-d 'password=...'`, `?access_token=`, `Authorization: Basic ...` and `Proxy-Authorization: Basic ...`, `AWS_SECRET_ACCESS_KEY=...`, `https://user:pass1234@host`, `Authorization: Bearer <20+ characters>`, `.netrc`-style is not refused (see below).

**Still sent to the model (misses, 47 of 73), the ones that matter most:**

- JSON bodies: `-d '{"password": "hunter2hunter2"}'`, `{"password":"hunter2"}`, `"api_key": "abcdefghijklmnop"`, `"client_secret": "..."` (the pattern needs `password` straight before `:` or `=`, and a closing quote breaks it).
- `Cookie: session=...`, `curl -b 'sid=...'`, `--cookie`.
- Env-var style: `FOO_TOKEN=abcdefghijklmnop123456`, `export GITHUB_TOKEN=...`, `MY_API_KEY=...`, `SECRET_KEY=...`, `export API_SECRET=...`.
- `.netrc` style: `machine api.example.com login bob password s3cretpassw0rd`.
- A lower-case `authorization: bearer <long token>` (the Bearer pattern is case-sensitive); `Bearer` with fewer than 20 characters (`Bearer short123`); `Authorization: <bare token>`; `--oauth2-bearer`.
- Other header and query names: `Private-Token`, `Api-Token`, `X-Amz-Security-Token`, `?refresh_token=`, `?id_token=`, `?auth=`, `?access_key=`, `?signature=`, `?sessionid=`.
- `-u admin:pw` (3-character minimum applies to `pw`: 2 characters), `-u admin`, `--user=admin:supersecret`, `-uadmin:supersecret`.
- Bare base64 blobs (`dXNlcjpzdXBlcnNlY3JldHBhc3N3b3Jk`), and token shapes outside the list: `sk_live_...`, `rk_live_...`, `glpat-...`, `npm_...`, SendGrid `SG.x.y`.
- Percent-encoded or line-split text: `%41%75%74%68 token=...%31%32`, a `Bearer` split by a backslash-newline.

Some of these cannot be caught by any pattern (a bare base64 blob, a Cookie of unknown shape); the verdict does not require them all. The JSON body, Cookie, env-style, `.netrc` and lower-case `bearer` forms are ordinary and are the ones to fix.

**False positives, blocked although the text is ordinary documentation (B7, RAN, 17 of 82):**

- `curl -u username:password https://api.example.com`, `curl -u user:pass ...`
- `https://user:password@api.example.com`, `https://USER:PASSWORD@...`, `https://username:password@...`
- `password: string, the user's password (required)`, `password: required, min 8 characters`, `password=required`, `password=hunter2` (the latter is a toy value)
- `Authorization: Bearer access_token_value_goes_here`, `Authorization: Basic base64(user:pass)`, `Authorization: Basic dXNlcjpwYXNz (example from docs)`
- `?token=REPLACE_ME_WITH_TOKEN`, `?api_key=INSERT_API_KEY_HERE`, `Bearer YOUR_API_KEY_HERE_PLEASE`, `?key=APIKEY12345`
- `GET /items?key=created_at_desc` (a sort key; the `key=` query rule fires on any 8+ character value)

Placeholders that pass: `<YOUR_TOKEN>`, `{token}`, `$TOKEN`, `${API_KEY}`, `YOUR_API_KEY`, `your-api-key`, `<api key>`, `xxxxxxxxxxxx`, `********`, `-u $USER:$PASS`, `-u '<user>:<password>'`, `"password":"<password>"`, `"password":"string"`, prose like "The key field is the pet id", "the page token returned by the previous call", `?page_token=...`, `?cursor=...`, UUIDs and `ord_...` ids in paths. The block is a refusal with a clear message (400 `credential_in_text`), so the person can edit the text and retry; it is an annoyance on `curl -u user:pass` and `user:password@` placeholders rather than a data problem.

**The model's own answer (RAN, `/tmp/m8v2/draftout.sh`).** An answer holding `sk-ant-...` or `Bearer <20+>` is refused (`draft_invalid`), as is `https://u:pw@host`. These are saved as suggested tools: `password=hunter2hunter2` in the description, `X-API-Key: abcdefghijklmnop123456` in the assumptions note, a 40-character token inside the URL path (`/v1/abcdef.../pets`). A query string in the URL is dropped. The scan on the answer is the older `containsCredential`, not the new request check. Low: the input is screened first, so the model can only repeat what the person already pasted without it being flagged, or invent a value. A suggested tool still needs a person to accept it, and accept-all leaves drafted tools alone (RAN: 5 drafted tools, accept-all returned `accepted: 0, remaining: 5`, publish stayed held with 409 `suggestions_pending`).

## B3: object-named tools (FIXED, RAN)

An upstream that lists `constructor`, `toString`, `valueOf`, `hasOwnProperty`, `isPrototypeOf`, `propertyIsEnumerable`, `toLocaleString`, `normal_tool` imports all eight as live tools (no suggestion mark), they publish (toolCount 8), and `constructor` can be called. `__proto__`, `__defineGetter__`, `__lookupGetter__` are skipped with the name-rule reason (the existing rule: names must start with a letter). Refresh with those names is covered by `Object.create(null)` (SOURCE; not run with those names).

## B4, B5 (unchanged, as declared)

B4: a 1,500,000-character description imports as 1,024 characters, `warnings: []`, `skipped: []` (RAN). B5: a 200 `text/html` reply still says "the address answered with HTTP -1" (RAN). Both low and documented in the handoff.

## B6 (FIXED, RAN)

`secret` set to `5`, `true`, `["a"]` or `{"a":1}` gives 400 "secret must be a secret name". `null` and `""` mean no credential (fine). `"nope"` gives 404 secret not found.

## Refresh and the fixes (RAN, `/tmp/m8v2/refresh*.sh`, `legacy*.sh`)

- **Local name and credential kept.** After a person renamed `echo` to `my_echo`, switched its credential to `other-token` and edited its description: a refresh with nothing changed upstream reports `unchanged 3`, no proposal. After the upstream changed the description, `changed: [echo]`; the live tool keeps its name, credential and description, and the proposal beside it carries the upstream's description with the local name and credential. PASS.
- **Hash compared against the upstream's last answer.** The proposal appears only for a real upstream change; going back to the old text clears the proposal (`pend: null`). PASS.
- **Migration 0008 on a database that already has tools.** Built a database with the code from before the column (3 tools, one with a local edit, one with a proposal made by the old code), then started the current app over it: the migration applied without error, existing tools kept working. Behaviour for tools without a hash (they get the fallback, "compare with what the tool says now"): the first refresh reports `unchanged 1, waiting 2` — the old-code proposals stay and are not cleared, including the false proposal the old code made for the locally edited tool (its pending text was the upstream's original text). After accept-all the hash is set and the next refresh gives `unchanged 3, waiting 0`. So the fallback works for unedited legacy tools; for a legacy tool with a local edit the first refresh still misreads the edit as an upstream change (L6; one wrong proposal, cleared by rejecting it).
- **Revert and the pending update.** Reverting a live tool with a proposal waiting (`POST /tools/{id}/revert {"version":1}`) does **not** clear the proposal (still `pend: true` after the revert); only "the upstream took it back", accept and reject clear it. After the revert, accepting the proposal re-applies its old name and credential (see B8). The code has no revert-specific handling (SOURCE: `revertTool` calls `updateTool` with no `clearPending`), so if "revert clears the pending update" was intended, it is not so.
- **Reject remembered.** A rejected change is not proposed again across two refreshes (`waiting` stays 0; a different later upstream change is proposed). PASS.
- **Removed tools.** Upstream dropped `extra`: reported in `removed` on every refresh, kept on the server, publish and call still possible; calling it succeeds against my lenient upstream (it answers any name) because Toolsmith relies on the upstream to refuse (L4, unchanged). Added `newtool` arrives suggested; publish held (409, "2 suggested tools are waiting" counted the suggestion and the pending change).
- **Accept all.** Applies proposed changes (one new version each) and accepts new suggestions; `drafted` and `private` suggestions stay. With a failing update (see B8, a name clash) the answer was `accepted 0, remaining 1, failed [{tool, reason}]` and the rest were not blocked; publish stays held; accept on that tool gives 409 `name_taken`; reject clears it. PASS. I could not make an update fail by deleting its secret: deleting a secret that a tool uses is refused with 409 `secret_in_use`.
- **Listing deadline.** An upstream whose pages each take 10 s and never end: list and import both stop with `upstream_timeout` at 60 s (not after 100 pages). PASS.
- **Session termination against a stateful upstream.** My stateful server rejects calls without a live session. Preview, import, call and each list got an `initialize`, a follow-up, the SSE `GET` (answered 405) and then a `DELETE` with the same session id; every session I counted (4 of 4, then one more from the export) ended with a `DELETE`. PASS, for the app and for the exported project.
- **Export (run for real).** (a) A project exported from a server with a vault credential: no credential in the zip or folder (`grep` found nothing), `secrets.json` holds only the variable name `TS_SECRET_UP_TOKEN_TOKEN`; `npm install` works; with the variable set the upstream received `Bearer <the value>` and the answer showed `[redacted]`; without it: "set the environment variable TS_SECRET_UP_TOKEN_TOKEN (credential 'up-token')". (b) The exported project against the real public server (DeepWiki): `read_wiki_structure` and `ask_wiki_question` returned real answers; an unknown tool gives "tool not found". The exported project has no private-address guard (it runs on the owner's machine; not claimed by the spec).
- **Real public server through import, call, export.** `https://mcp.deepwiki.com/mcp`: 3 tools (`ask_wiki_question`, `read_wiki_contents`, `read_wiki_structure`); a byte-for-byte comparison (`jq -S`, `cmp`) of names, descriptions and input schemas between a hand-made `tools/list` and the imported tools: identical. Called all three from the playground (200, real content, `ask_wiki_question` 9 s); refresh gave `unchanged 3`; export installed and ran as above.
- **SSRF, app with private addresses blocked.** `127.0.0.1`, `localhost`, `[::1]`, `0x7f000001`, `2130706433`, `[::ffff:127.0.0.1]`, `169.254.169.254`, `10.0.0.5`, `192.168.1.1`, `127.0.0.1.nip.io`, `localtest.me` are all refused with `blocked_address`; my upstream saw zero requests from them.

## Bugs

### B2 (medium, still open): the pasted-text guard misses ordinary credential forms
Repro: workspace with suggestions on; `POST /api/v1/servers/{id}/imports/text` with `{"text":"curl -d '{\"password\": \"hunter2hunter2\"}' https://x.com"}`. Expected 400 `credential_in_text`; got the text sent to the model (200 or a later model error). The same for `curl -H 'Cookie: session=abcdef1234567890abcdef' https://x.com`, `export GITHUB_TOKEN=abcdefghijklmnop123456`, `machine api.example.com login bob password s3cretpassw0rd`, `curl -H 'authorization: bearer abcdefghijklmnop123456' https://x.com`, `curl -H 'Private-Token: abcdefghijklmnop123456' https://x.com`. Cause (SOURCE): `app/src/shared/security-score.ts` `REQUEST_CREDENTIALS`: the password/token rule needs the name directly before `:` or `=` (no closing quote, no `_TOKEN` suffix), the `Bearer` rule is case-sensitive and needs 20 characters, the header-name list is fixed, no Cookie rule.

### B7 (low): the guard blocks normal documentation placeholders
Repro: same route with `curl -u user:pass https://api.example.com`, or `https://user:password@api.example.com`, or `password: string, the user's password (required)`, or `GET /items?key=created_at_desc`. Got 400 `credential_in_text`. Cause (SOURCE): `PLACEHOLDER` only skips values starting with `your/my/xxx/***/example/changeme/redacted`, or equal to `token`/`key`; `user:pass`, `username:password`, `required`, `string`, `INSERT_...`, `REPLACE_...`, and a plain word after `key=` are not skipped.

### B8 (medium for credentials, low otherwise): a proposed change carries the name and credential from the moment it was proposed, and accept applies them
Repro: server with an imported tool `echo` that uses credential `up-token`; person renames it to `my_echo` and sets credential `other-token`; the upstream changes the description; refresh (proposal made, carries `my_echo` and `other-token`); the person now reverts the tool to version 1 (name `echo`, `up-token`) or edits its credential again; `POST /tools/{id}/accept`. Result: the tool becomes `my_echo` with `other-token` again (RAN: after revert, v3 `echo/up-token`; after accept, v4 `my_echo/other-token`). Likewise, if the person renames the tool and another tool takes the old name, accept and accept-all fail with `name_taken` for that tool (RAN; reported in `failed`, the person must reject it). Cause (SOURCE): `mcp-service.ts` `refreshUpstream` builds `proposal` with the tool's name and `authRef` at refresh time and stores it in `pending_definition`; accept applies that stored definition as is. This is the documented "accepting later replaces the edit" (handoff item 3) but the effect on the credential (silently switching which vault secret a tool uses) is more than a description edit. Fix idea: on accept, take name and `authRef` from the live tool and only the description and input schema from the proposal.

### B4, B5 (low/cosmetic, unchanged): see above.

## Limitations noted (not counted as bugs)

- **L6:** a tool imported before migration 0008 that a person had already edited is read as "changed upstream" on the first refresh (one wrong proposal, no data loss).
- **L7:** a refresh uses the credential of the first stored tool that has one (`stored.find(t => t.definition.authRef)`), unless a `secret` is named. After a person gives one tool a different credential, which one a refresh uses depends on tool order (my refresh used `up-token`, not the renamed tool's `other-token`). Harmless when all tools came from one upstream and credential; confusing when they diverge.
- Attempt-1 limits L1 to L5 still stand (re-encoded credential echo, short basic-auth usernames, dotted tool names, dropped tool fails only if the upstream refuses, credential in `#fragment`).

## Not checked

- Full `vitest run` and the M2, M3, M5, M6, M7 walkthrough scripts (only the M8 test files and the M8 walkthrough). M9 files in the worktree are not mine.
- Hostile-reply cases from attempt 1 (300 MB reply, redirect after `initialize`, echoed credential spellings) were not re-run against the current code. The unit tests for them pass.
- Try Chat through a model, and the browser UI.
- A refresh that fails halfway for a reason other than a name clash (for example server size limit), and Postgres, the Linux sandbox.
- The campaign agent's MCP server (no address given).
- A real model's behaviour on prompt injection inside pasted text (stand-in model only).
- Refresh with the names `__proto__` and similar actually run (they are rejected by the name rule before a mark is looked up).

## Cleanup

All my processes (apps on 3781, 3783, 3784, 3785, 3786; upstream 4781; stand-in model 4782; HTML servers 4783, 4784) were stopped; the other dev server on port 3000 was left alone. `app/tsconfig.json` was rewritten by `next dev`; I restored it to the committed content (`git status` shows no change from me). My `.next-verify-*` folders were removed. Scratch files are in `/tmp/m8v2`. The untracked `docs/verification/M9-verification-attempt2.md` and `importer-python/src/toolsmith_importer/packages.py` are not mine.

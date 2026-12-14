# Verification: GATE-MVP-D1, part c (M6: export and security score)
Model: Claude Opus 5.5 (claude-opus-5-5)   Date: 2026-12-14   Commit verified: 1104fb1 (branch `mvp`)

## Scope

GATE-MVP-D1 says every M0 to M6 item is still PASS on the current commit. This part covers **M6**: M6-T1 to T3 and M6-D1 to D4, as written in `MILESTONES.md`.

The code is the same as at the last M6 PASS (attempt 17, commit 5674443). I checked this myself: `git diff --stat 5674443 1104fb1` lists only `MILESTONES.md`, `docs/DECISIONS.md` and `docs/verification/M6-17.md`. So this is a fresh re-run, not a re-design.

I did **not** reuse earlier verifiers' scripts. Their lab under `/tmp/m6v17` no longer exists, so I wrote my own from scratch (listed below).

Blocking rule: a finding blocks only if an item fails its D or T text as written, or if ordinary use gives a 500, a hang, a wrong result or a leaked credential. The owner has accepted these limits, so they are informational here:
- scoring and export take about 3 s on a server at the limits;
- the behaviour over 200 files;
- the two documented differences between live calls and exports;
- a stored file can't be deleted.

## How I tested

- **Checkout:** `git archive 1104fb1`, extracted into `/tmp/gate-d1c`. I never touched the builder's worktree. This report is the only file I added. I committed and pushed nothing.
- **Build:** `make install` exit 0, `pnpm --dir app build` exit 0 (production standalone build), and `go build` of the gateway exit 0.
- **Lab** (all on 127.0.0.1, ports 9940 to 9947):
  - the production app (`.next/standalone/server.js`) on 9940, with PGlite on disk;
  - my own echo upstream on 9941 (`client/echo-upstream.mjs`). It reflects whatever credentials it receives, in 8 spellings, and logs every request;
  - the real importer on 9942;
  - the real sandbox worker on 9943 (macOS Seatbelt);
  - the real Go gateway on 9944;
  - exported servers over HTTP on 9945 to 9948.
- **Walkthrough:** used ports 9950 to 9954.
- **My scripts:** all in `/tmp/gate-d1c-lab/client/`. Outputs are in `/tmp/gate-d1c-lab/out/` and logs in `/tmp/gate-d1c-lab/logs/`.
  - `lib.mjs`: shared helpers, including MCP clients built on the SDK each export installs.
  - `f1.mjs`: credential echo.
  - `d1.mjs`: exports from both sources compared with the playground.
  - `scan.mjs`: searches exported files for planted secrets.
  - `scorelab.mjs` and `age-key.mjs`: the eight score checks, including key rotation.
  - `limits.mjs`: the documented size limits.
  - `pins.mjs`: an export with a pinned Python package.
  - `npmstart.mjs` and `npmstart-sdk.mjs`: the documented `npm start` command.
- **Clean-up:** I stopped every process I started. Ports 9940 to 9959 are free (`lsof` shows no listeners), and no process from `/tmp/gate-d1c*` is left. I started Docker Desktop to try the image scan and quit it afterwards.

## Results

| Item | Result | Evidence |
| --- | --- | --- |
| Code unchanged since the M6 PASS | Confirmed | Docs only (see Scope). |
| `make test` | PASS | Go ok (gateway, mcpclient). Vitest: 492 of 492 tests in 33 files. Importer: 140 passed. Sandbox: 70 passed, 6 skipped. All exit 0. |
| `scripts/test_M6_walkthrough.sh 9950 9951 9952 9953 9954` | PASS | `PASS: M6 walkthrough`, 54 `ok`, 0 `FAIL`. Its ports were free afterwards. |
| M6-T1 one-click export, credentials from env vars | PASS | `GET /servers/<id>/export` gives a zip named after the server (see the walkthrough). Credentials come from `TS_SECRET_<NAME>_<PART>` variables or a `.env` file (F3). With no credential set, the export gives a clear error and sends nothing. |
| M6-T2 score 0–100 with A–F grade, coverage recorded | PASS | Every score is a number from 0 to 100 with a grade. `docs/security-score.md` records the 8 checks, the items the platform provides, and the items not covered. |
| M6-T3 score shown while building; each lost point names its item and a fix | PASS (API, plus the UI read in code) | Every finding has `item`, `fix`, `url` and `points`. The server page renders `SecurityScorePanel` (read in code; I didn't click through the UI). See F6. |
| **M6-D1** an export starts with its documented commands and behaves as the playground did | **PASS** | F1, F2, F3. |
| **M6-D2** no exported project contains a credential | **PASS** (files and zips). Docker image: **NOT RUN** | F1, F4, F5. |
| **M6-D3** the score changes when a scored problem is introduced or fixed | **PASS** | All 8 checks move both ways (F7). |
| **M6-D4** every lost point links to its checklist item | **PASS** | 23 of 23 findings link to the right SlowMist section, and the sections and items exist in the live checklist (F8). |
| Documented limits spot-check | PASS | F9. |
| Docker image build and scan | **NOT RUN** | F5. |

## Findings

### F1. Credential echo: 506 cases, no leak, and the same requests on every surface (INFORMATIONAL)

**What I did:** `f1.mjs` sets up one server with 7 credentials:
- a bearer token containing `/` and `+`;
- an API key in a header;
- an API key in the query string, containing `+ / =`;
- basic auth with a long user name;
- basic auth with a 3-character user name;
- a 4,096-character bearer token;
- an 8-character key (the shortest that is still hidden).

It adds 14 tools and publishes the server. Then it runs each case in four places: the playground (`POST /tools/<id>/call`), the export over stdio, the export over HTTP, and the published gateway. The exports get their credentials as environment variables.

The 506 cases:
- **56 echo cases** (7 credentials × 8 spellings): raw, base64, every byte %-encoded, double URL-encoded, `\uXXXX`, `&#NN;`, upper case, and a 500 page in UTF-16LE with a BOM;
- **450 cut cases** (9 credential/spelling pairs × 50 offsets): each one places a credential spelling so it starts 40 bytes before to 9 bytes after the 1 MB cut.

**What happened (run 2, `out/f1.log`):**

```
cases 506, diffReq 0, gwDiffText 0, gwDiffReq 0, pgLeak 0, exLeak 0, httpLeak 0, gwLeak 0, tailLeakMax 0, notCut 0, pgErr 0, diffText 7 (diffOnlyUA 7)
```

- The upstream received exactly the same requests from all four surfaces (method, URL, `Authorization`, `X-Api-Key`, body).
- The gateway's text matched the playground's in all 506 cases.
- The export's text matched in 499. The other 7 are the `raw` echo cases. That echo shows the request's headers, and the export sends `user-agent: toolsmith-export/0.1` where the app sends `toolsmith/0.1`. With that one header made equal, all 7 are identical (see F2).
- The leak check searched for every claimed spelling: each value and its padded, unpadded and URL-safe base64, plus their URL-encoded (1 to 3 times), `\u`, HTML-entity and form-encoded forms, ignoring case. It found 0 leaks on all four surfaces.
- No cut answer ends with any part of a secret.
- The 3-character user name `abc` is visible, as documented: it is too short to hide.
- Exported files and the zip contain none of the 7 credentials (0 hits).

**Run 1** gave the same counts except `tailLeakMax 1`, on 30 of the 50 `key8` cut cases. My check measures whether an answer ends with the start of a credential. The padding before the credential is the letter `x`, so a random 8-character key that starts with `x` matches one character of padding. I didn't record run 1's key, so this explanation is inferred, not proven. Run 2, with a key that starts with `r`, gave 0. This is my script, not the product.

**How sure:** I ran all 506 cases twice over HTTP against the real app, sandbox and gateway.

### F2. Both sources export and behave as the playground did (INFORMATIONAL; known differences only)

`d1.mjs` (`out/d1.log`) built two servers:
- **OpenAPI:** an import of a spec with 8 operations, against my upstream. It covers:
  - a path parameter with `a b/../c?d#e`;
  - an integer query parameter and an array query parameter;
  - a JSON body and a form body;
  - status codes 404, 418 and 500;
  - a 302 that must not be followed;
  - a 3 MB answer cut at 1 MB;
  - two tools that use vault credentials (bearer, and a query key) through `authRef`.
- **Python:** an import of 5 files that gives 9 tools. It covers:
  - a helper module;
  - a package with a relative import;
  - `Literal`, `list[int]`, `date` and `X | None` arguments;
  - a tool that raises an error;
  - `len(os.environ)`;
  - Unicode;
  - a 70,000-character result.

Each server was published, exported, installed with `npm install`, and run on stdio and on HTTP with its secrets in environment variables. I called each of 25 cases on all four surfaces.

- `tools/list` is the same as the playground's on stdio, HTTP and the gateway, for both servers.
- **25 of 25** cases sent the same requests to the upstream.
- The playground, export and gateway agreed on whether each call was an error in all 25.
- The text was identical in 19. The other 6 are:
  - 5 argument errors whose wording differs. For example, the playground answers `400 invalid_arguments "limit: must be >= 1"`, while the export says `limit: must be >= 1`. This difference was accepted earlier (M6-2).
  - 1 is the `user-agent` echo from F1.
- With no credential set, the export answers `set the environment variable TS_SECRET_REST_BEARER_TOKEN (credential 'rest-bearer')` and sends nothing upstream (0 requests).

**About the user-agent:** the export identifies itself as `toolsmith-export/0.1`, the app as `toolsmith/0.1`. Verification M6-1 called this intentional. It isn't recorded in `DECISIONS.md` or `security-score.md` among the documented live-versus-export differences. It shows up only when an upstream echoes or filters on User-Agent. It isn't a wrong result, so it is informational. Optionally, add a line to the documentation.

**Not run:** a live public upstream (everything ran against my local upstream); Postgres (PGlite only).

### F3. The documented commands work (INFORMATIONAL)

- `npm install` succeeded on every export I unzipped (7 projects).
- `npm run start:http` with a filled-in `.env` (copied from `.env.example`) read both the credential and `MCP_AUTH_TOKEN` from the file. The upstream received `Bearer dotenv_bearer_ABC123xyz`, the value from `.env`.
- With an empty `MCP_AUTH_TOKEN`, HTTP mode refuses to start. Over HTTP, a missing or wrong token gets 401 (walkthrough).
- `npm start` speaks MCP over stdio. **Small caveat:** npm prints its own four banner lines (`> d1-python@1.0.0 start`, `> node server.js` and two blank lines) on stdout before the JSON-RPC.
  - The official SDK client ignores them: 4 parse errors were reported to `onerror`, and `tools/list` and `tools/call` still worked (`npmstart-sdk.mjs`).
  - A stricter client might not cope. The README's client configuration uses `node server.js`, which is clean, so this matters only for someone who points a client at `npm start`.
  - Informational. Possible fix: tell readers to use `node server.js` (or `npm start --silent`) when a client starts the server.
- `npm run setup:python` installed `idna==3.7`, and the pinned tool answered `"xn--bcher-kva.example"` in the export and through the gateway. The playground answers `ModuleNotFoundError: No module named 'idna'`. That is the documented M5 behaviour (DECISIONS F40), so informational.

### F4. No planted secret in any exported file or zip (INFORMATIONAL)

`scan.mjs` (`out/scan.log`) set up:
- secrets of every type: bearer, header key, query key, and basic;
- three servers that use them: REST, an OpenAPI import with a credential attached, and Python plus REST;
- a canary (a marker that is not a secret) in tool descriptions and a Python docstring, to prove the scan can see.

It searched each export's files, its zip bytes and its inflated zip entries for 48 spellings: raw, base64 in three forms, URL-encoded, hex, `\u` and UTF-16LE of every value, including `Bearer …`, `user:pass` and `Basic …`.

- **0 hits**, and the canary was found 10 times.
- The `f1` export (7 more credentials) also had 0 hits (F1).
- The walkthrough's own scan passed.
- `.env` is listed in `.gitignore` and `.dockerignore`.

### F5. Docker image: NOT RUN (INFORMATIONAL)

Docker Desktop was installed but not running. I started it, and `docker build` of the Python export failed with:

> Sign in to continue using Docker Desktop. Membership in the [lgads] organization is required. Sign in enforced by your administrators (via registry.json).

So the image wasn't built or scanned. The `Dockerfile` (read only) copies the project after `.dockerignore` excludes `.env`, runs as `USER node`, and bakes in no credentials. Earlier rounds (M6 attempts 8 to 10) built and scanned the image. I quit Docker Desktop afterwards.

### F6. The score panel refreshes only when tools change (INFORMATIONAL; read in code only)

`SecurityScorePanel` reloads when `refreshKey` changes, and that key is built from tool ids and versions only (`app/src/app/servers/[serverId]/page.tsx`). Adding a pin or creating or revoking an access key changes the score over the API, but the panel on the open page doesn't update until a reload or a tool change.

This doesn't break M6-T3: the score is shown while building, and every finding shows its item, fix and link. I didn't check the UI in a browser.

### F7. All eight checks move both ways (INFORMATIONAL)

`scorelab.mjs` (`out/scorelab-main.log`, `out/scorelab-rotate2.log`) ran over HTTP. Each check had its finding on the problem tool or file, and the finding was gone after the fix:

| Check | Problem introduced | Score: before → problem → fixed |
| --- | --- | --- |
| input-validation | text input without `maxLength` | 100 → 75 → 100 |
| credential-management | `ghp_…` token in a description | 100 → 75 → 100 |
| sensitive-data-identification | input named `api_key` | 100 → 75 → 100 |
| external-service-authentication | base URL `http://api.example.com` | 100 → 75 → 100 |
| secure-coding-practices | Python `eval`; fixed by removing the tool and importing a clean file | 75 → 62.5 → 75 |
| tool-behavior-constraints | unrestricted `url` input; fixed with a `pattern` | 100 → 80 → 100 |
| dependency-management | `import yaml` with no pin; fixed with `pyyaml==6.0.2` | 75 → 60 → 80, then back to 60 when the pin is removed |
| api-key-rotation | key aged 100 days | 100 A → 85.7 B → 92.9 A (new key) → 100 A (old key revoked) |

For key rotation I stopped the app, set the key's `created_at` back 100 days in PGlite, and restarted the app.

The Python servers start at 75 because the imported `ok(n: int)` has an integer input with no bounds. That is an input-validation finding, as documented. The `fixed` score of 80 for dependency-management is above its starting 75 for a related reason: the problem file added a second tool, `parse`, whose text input fails input-validation. The pin fixes only the dependency finding.

### F8. Every lost point links to its checklist item (INFORMATIONAL)

- **Every finding seen:** all 23 (21 in the main run, 2 in the rotation run) have the right item name for their check, a fix of at least 10 characters, and points above 0. Each URL is `https://github.com/slowmist/MCP-Security-Checklist#<section>` with the right section for its check. Lost points equal the sum of the findings' points (within 1).
- **Against the live checklist:** I downloaded the current checklist README. All four linked sections exist as headings: Tools Security, Server Authentication & Authorization, Data Security & Privacy, and Supply Chain Security. Each of the 8 items appears in its section with the priority the score uses (7 High, API Key Rotation Medium).

### F9. The documented limits hold, with clear refusals and no 500 (INFORMATIONAL)

One run each over HTTP (`out/limits-*.log`, `logs/limits-big.log`):

| Limit | What I did | Result |
| --- | --- | --- |
| 5,000 Python files | 25 imports of 200 files | All 25 accepted (4.7 s). File 5,001: `400 server_too_large` "a server may hold at most 5000 Python files…". Score 200 in 0.9 s, export 200 in 1.0 s. |
| 20,000 tools | 20 imports of 1,000 functions | All 20 accepted (7.8 s). Tool 20,001: `400 server_too_large` "…at most 20000 tools…". |
| 12 MB of definitions | 12 tools of 0.988 MiB (11.85 MiB) | All accepted. A 13th tool of 0.25 MiB, and a 0.25 MiB new version of an existing tool, both got `400 server_too_large` "…over 12 MB of tool definitions (all versions count)…", with 12 tools kept. Publishing at the limit: 201. |
| 10 MB of Python files | files of 0.99 MB each | 10 accepted. The 11th: `400 server_too_large` "a server may hold at most 10 MB of Python files…", 10 tools kept. |
| 20 kept versions | 22 publishes | All 201. Versions 3 to 22 are kept (20). Rolling back to 1 or 2 gives `404` "only the newest 20 published versions are kept"; rolling back to 3 gives 200. |
| Library cap | a workspace with 25,000 tools | Lists 2,000 (200, 1.5 MB, 0.4 s). |
| Library 16 MB cut | a workspace with 18 tools of about 1 MiB | Lists 16 (15.8 MiB): all 6 of `aa-defs` first, then 10 of `zz-defs12`. It says nothing about the 2 left out, as documented. |

Status codes seen across all limit runs: 200, 201, 400 and 404 only. The app log shows no errors.

### F10. Not checked (INFORMATIONAL)

- the Docker image (F5);
- Postgres (PGlite only);
- the Linux bubblewrap sandbox;
- Try Chat (needs a model key);
- the UI in a browser (the score panel was read in code);
- a live public upstream;
- re-measuring the accepted items: about 3 s at the limits, the over-200-file behaviour, the two known live-versus-export differences, and no way to delete a stored file. I took these as documented and didn't reproduce them.

## Verdict

At 1104fb1, M6 is still PASS:
- **M6-D1:** exports from both sources start with the documented commands and send the same requests as the playground, with the same answers. The exceptions are the accepted argument-error wording and the `user-agent` header.
- **M6-D2:** no planted credential appears in any exported file or zip (across both projects' files and zips).
- **M6-D3:** all eight checks move both ways, including key rotation.
- **M6-D4:** every lost point links to its item's real checklist section.
- **Tests:** the walkthrough (54 ok) and `make test` are green.
- **Limits:** every documented limit refuses clearly, with no 500 or hang.

The Docker image scan was not run, because Docker Desktop requires an organization sign-in on this machine.

VERDICT: PASS

| Item | Result |
| --- | --- |
| M6-T1 export with env-var credentials | PASS |
| M6-T2 score and grade, coverage recorded | PASS |
| M6-T3 score shown while building, item and fix per lost point | PASS (API; UI read in code) |
| M6-D1 documented commands, behaves as the playground did | PASS |
| M6-D2 no credential in an export (files and zips) | PASS |
| M6-D2 Docker image scan | NOT RUN |
| M6-D3 score moves when a problem is introduced or fixed (8 of 8 checks) | PASS |
| M6-D4 every lost point links to its checklist item | PASS |
| `make test` | PASS |
| `scripts/test_M6_walkthrough.sh` (ports 9950–9954) | PASS (54 ok) |
| Credential echo, 506 cases | PASS |
| Limits: 5,000 files, 20,000 tools, 12 MB, 10 MB, 20 versions, library cap and 16 MB cut | PASS |

1. **F1 (INFORMATIONAL):** 506 credential-echo cases on the playground, both export transports and the gateway: 0 leaks, 0 request differences, and the gateway text identical. The 7 export text differences are only the `user-agent` echo. Run 1's `tailLeakMax 1` came from my own check (a random key that probably started with the padding letter); run 2 gave 0.
2. **F2 (INFORMATIONAL):** OpenAPI and Python exports behave as the playground on stdio, HTTP and the gateway: 25 of 25 cases sent the same requests and agreed on errors. The text differs only in the accepted argument-error wording, plus the `user-agent` header (`toolsmith-export/0.1` against `toolsmith/0.1`), which isn't listed among the documented differences.
3. **F3 (INFORMATIONAL):** `npm install`, `.env`, `npm run start:http` and `npm run setup:python` all work. `npm start` puts npm's banner lines on stdout before the MCP messages. The SDK client tolerates them; the README's client configuration uses `node server.js`, which is clean.
4. **F4 (INFORMATIONAL):** 0 hits for 48 spellings of the planted secrets in 35 files and zips plus 3 inflated zips, with the canary found. The `f1` export also had 0 hits.
5. **F5 (INFORMATIONAL):** Docker image build and scan NOT RUN: Docker Desktop requires an organization sign-in. Dockerfile and `.dockerignore` read only.
6. **F6 (INFORMATIONAL):** the score panel refreshes only when tools change, so pin or key changes show after a reload. Read in code only.
7. **F7 (INFORMATIONAL):** all eight checks move both ways. Key rotation: 100 A → 85.7 B → 92.9 A → 100 A.
8. **F8 (INFORMATIONAL):** 23 of 23 findings carry the right item, fix and section link. The sections and items exist in the live SlowMist checklist with matching priorities.
9. **F9 (INFORMATIONAL):** every documented limit gives a clear `server_too_large`, a 404 for versions, or the library cap. No 500 and no hang.
10. **F10 (INFORMATIONAL):** not run: Docker image, Postgres, bubblewrap, Try Chat, the UI in a browser, a live public upstream, and re-measuring the accepted limits.

# Verification: GATE-MVP-D1 (part a: M0, M1, M2)
Model: Claude Opus 5.5 (claude-opus-5-5)   Date: 2026-12-14   Commit: 1104fb1 (branch `mvp`)

Scope: every Done-when (D) item, the plan (T) items and the Verification (V) steps of M0, M1 and M2, re-checked on the current commit. M3 to M6 belong to the other part of this gate.

## How this was run

- **Clean copy:** `git archive 1104fb1` unpacked into an empty folder, `/tmp/gate-d1a`. The builder's worktree was not touched. My scripts and logs are in `/tmp/gate-d1a-work`, and downloaded repositories are in `/tmp/gate-d1a-dl`.
- **Toolchain:** node 24.19.0, pnpm 11.22.0, go 1.27.1 (darwin/arm64), uv 0.12.5, macOS on an Apple chip.
- **Make:** `make install` exit 0. `make lint` exit 0 (go vet, eslint + prettier, tsc, ruff and mypy for both Python services). `make test` exit 0: gateway `ok`, Vitest 33 files / **492 passed**, importer **140 passed**, sandbox **70 passed, 6 skipped**. There were no timing failures.
- **Servers (ports 9900-9910 only):**
  - `make dev` recipe on 9900-9904 (see M0-D2).
  - Production build (`pnpm build`, standalone copied out of the tree, started with `env -i NODE_ENV=production`): app on 9905 with PGlite on disk, a second app on 9907 with **real PostgreSQL 16.2** on 9910, the importer (uvicorn) on 9902, and start-up cases on 9906.
  - Postgres came from the `pgserver` wheel's binaries, with my own data folder.
- **Could not run:** Docker (the daemon is not running), so there is no Linux, gVisor or x86-64 run. I also did not do a browser click-through of the UI. Pages only were fetched: `/`, `/sign-in` and `/sign-up` all return 200.
- **Clean-up:** I stopped everything I started (the dev stack by SIGINT to its process group, both apps, the importer and Postgres with `pg_ctl stop`). Afterwards `lsof -iTCP:9900-9919 -sTCP:LISTEN` is empty and no process mentions my folders. Something not mine holds 3000/8080/8081/8082, and I left it alone.

## Results

| Item | Result | Evidence |
| --- | --- | --- |
| M0-T1/T2 (options, recorded) | PASS | `docs/DECISIONS.md` lines 5-22: Gateway Go with the required wording; OD-1 (Next.js + tRPC, Python `ast` service, PostgreSQL, AWS ECS/Fargate) and OD-2 (gVisor on EC2-backed ECS), each with its reason. |
| M0-T3 (scaffold) | PASS | One folder per service: `app/`, `gateway/`, `importer-python/`, `sandbox/`. Each has lint, format and a test runner. The README has the run commands. |
| **M0-D1** | **PASS** | `scripts/test_M0_D1_decisions_recorded.sh` printed `PASS: M0-D1`. I also read the sections myself. |
| **M0-D2** | **PASS** | On the clean copy: `make install` 0 and `make test` 0. `make dev` could not run literally because 3000/8080/8081/8082 were held by another process. I ran the four recipe commands unchanged except for the ports (`/tmp/gate-d1a-work/dev.sh`). Gateway `/healthz` gave `ok`, the app gave 200, and both the M1 and M2 walkthroughs passed against it. SIGINT to the group stopped every process with no listener left (finding 1). |
| M0 V (fresh copy, README commands) | PASS | As above. `make lint` 0 as well. |
| **M1-D1** sign up, workspace, empty server | **PASS** | `test_M1_api_walkthrough.sh`: 21/21 on the dev server, the production PGlite build and Postgres. `m1.py`: sign-up 200; without a session 401; a new server has `[]` tools; a stranger gets 404 on the server, the same as a made-up id; a stranger creating a tool gets 404; sign-out, then 401. |
| **M1-D2** CRUD + a version per update | **PASS** | `m1.py`: create v1, three updates gave v2-v4, 10 concurrent saves gave versions 5..14 (all distinct), history 14, `?version=1` returns the original description, the list holds 1 tool. On Postgres, the walkthrough passed and 30 concurrent creates at the tool limit gave exactly 4 × 201. |
| **M1-D3** invalid definitions rejected clearly | **PASS** | 12 malformed definitions were each a 400 on POST and on PUT, each naming the field: raw secret in authRef, bad name, empty description, unknown executionType, non-object schema, missing name, invalid `pattern`, NUL in name, `$id`, an array body, and the credential-in-URL cases (`api_key=…`, `api%5Fkey=…`, `user:pw@`). A `{k}` placeholder and `format=json` are accepted. No tool or version was added. Bad JSON gives 400 `invalid_json`; `text/plain` gives 415. |
| M1-D4 CI + staging | NOT RUN (deferred) | Deferred by the owner (DECISIONS, "Process exceptions"). Not counted as a failure. It still has to be met before GATE-PROD. |
| M1 V1 (UI + API walk) | PASS (API); UI not clicked | API as above. UI pages load (200). No browser walk-through. |
| M1 V2 (malformed definitions) | PASS | Same as M1-D3. |
| M1 V3 (CI history) | NOT RUN (deferred) | Goes with M1-D4. |
| M1 auth/session extras | PASS | **Origin:** `https://evil.example`, `null`, another port and the suffix trick each gave 403 on REST and tRPC; my own origin gave 201; sign-up from a foreign origin gave 403 `INVALID_ORIGIN`. **Request limits:** 70 KB sign-up gives 413 "larger than 64 KB"; an 11 MB body gives 413 "larger than 10 MB" (also chunked); a 101-character workspace name gives 400 and 100 characters gives 201. **NUL:** in workspace and server names, a located 400. |
| M1 vault + start-up checks | PASS | **Vault:** I planted a bearer secret. Create and list never return the value. There were 0 hits for it in the PGlite data folder, the app log and the importer log. A 3-character value gives 400. **Start-up (`startup.sh`):** a missing key with data on disk, a short key, a key with junk on the end, a wrong key against the stored secrets, a missing `BETTER_AUTH_SECRET`, and an unreachable Postgres each made the app exit with code 1 and a clear "Toolsmith cannot start: …" line. In-memory dev starts with a warning. The right key starts and the data opens. |
| **M2-D1** every path → tool, valid schema | **PASS** | My own `compare.py` (PyYAML + jsonschema, independent of the app's code) on the 5 fixture specs over HTTP: 12 operations → 12 tools. Every path/query parameter, its `required` flag and type, and the body match. Every inputSchema passes the JSON Schema 2020-12 meta-schema and is `type: object`. 0 problems. `webhook-example` has no paths; its webhook is listed as skipped with a reason. |
| **M2-D2** every typed public function → tool | **PASS** | 3 fixture files gave 11 tools (inventory 2 via `__all__`, scheduling 5 including `bytes`, text_utils 4). The parameter names, required flags and basic types match the signatures; 0 problems. |
| **M2-D3** invalid input says where, nothing half-imported | **PASS** | `broken.py`, 17 cases, each a 400 naming the place, **0 tools saved** each time. Examples: YAML `line 11, column 1`; cut JSON `line 1, column 88`; Swagger 2.0; `openapi: 4.0.0`; dangling `$ref` → `paths./b.post`; NUL (escaped and raw) → `paths./n.get.description` and `paths./ok.get.operationId`; duplicate key → `line 9, column 3`; alias bomb; top-level array; 6,000 operations; a 4 MB key with NUL + C1 + bidi → 400 of 4,357 B; Python syntax error among good files → `bad.py:1:7`; NUL in file 17 of 32 → `f17.py:0:0`; indentation → `ind.py:2:1`; 25,001 functions → `too_many_functions`. The walkthrough adds: a changed file gives 409; a non-GitHub or internal repo URL gives 400. |
| **M2-D4** report lists every skip with a reason | **PASS** | Fixtures: every skipped def has a reason (private, not in `__all__`, method, missing hint, `*args`). Repo `python-slugify` (`slugify/`): 18 `def`s, counted with `ast`, are all accounted for (4 created + 18 skip entries), 0 empty reasons. `python-validators` (`src/validators`): 97 `def`s all accounted for (51 created, 116 skips), 0 empty reasons. Walkthrough: a re-import lists 3 skips with reasons; QUERY operation, match blocks and nested-class methods are listed. |
| M2 V1 (fixtures + new spec + new Python) | PASS | Fixtures as above. **New specs (APIs.guru):** xkcd 2/2, Spotify 88/88, NYTimes Books 6/6, DigitalOcean 290/290 operations, **386 tools, 0 problems** in my comparison. **New Python:** a hand-written `hand.py` (Literal, Optional, date, Path, keyword-only, async, untyped, private, method) gave 4 exact tools and 3 skips with reasons. The `python-slugify` and `python-validators` repo imports ran from live GitHub. |
| M2 V2 (by hand) | PASS | Read by hand: `hand.py` `tag` → `items` array of strings required, `mode` enum a/b default "a", `limit` int-or-null default null; `kw` → `a`, `b` required and `c` number default 2.5; `area` → parameter descriptions from `Args:`. slugify's own `slugify()` is skipped with reason `unsupported type (re.Pattern[str])`, which is correct for its signature. |
| M2 V3 (broken inputs, no partial import) | PASS | Same as M2-D3. Also on Postgres: the M2 walkthrough gives PASS (33 ok). |
| M2 per-server limits (`assertServerWithinLimits` under `lockServer`) | PASS | **Code:** read `services.ts`. All four ways that add files, tools or versions take `lockServer` and then call the helper in the same transaction: `createTool` (l.254), `updateTool` and so `revertTool` (l.275/316), `importTools` (l.523/596) and `copyTool` (l.775/813). A search shows no other insert into `tools`, `tool_versions` or `server_files`. **Over HTTP (PGlite):** <br>• 10 MB of Python: 10 × 1 MB imports OK, the 11th and 12th get `server_too_large`, 10 tools kept. <br>• 5,000 files: 25 × 200-file imports OK; the 26th and file 5,001 are refused with the message. <br>• 20,000 tools: 4 × 5,000 imports OK, the 5th refused, create #20,001 refused; the list of 20,000 tools is 14.3 MB and takes 3.1 s. <br>• 12 MB of definitions: 12 saves of a 900 KB tool OK, the 13th refused (11.7 MB held); revert and create at the limit refused. <br>• Copy: onto a target holding 0.6 MB, 9 copies OK and the 10th refused. <br>**Postgres races:** 30 concurrent creates at 19,996 tools gave exactly 4 × 201 and 26 refused (20,000). 18 concurrent 1 MB copies onto 0.6 MB gave exactly 9 × 201 twice. No deadlock or error in the app or Postgres logs. The 100 MB combined cap cannot be reached past the 12 MB + 10 MB caps; it is an upper bound only. |
| M2 import pool fairness (smoke) | PASS | `pool.py`: 4 accounts, each keeping 2 heavy imports running (about 2 s of parsing each, 26 runs). Meanwhile a new account got **6 of 6** small imports through in 0.2-1.1 s, and an ordinary GET answered in 0.01 s each time. I did not repeat the 40-160 account floods; their behaviour is an accepted limit. |
| M2 error size / clean-up | PASS | A 4 MB key with NUL, C1 and bidi gives a 4,357 B answer with no control or bidi characters. 200 broken f-string files give 20,386 B: 30 issues plus `and 170 more`, no control characters. Every other error is under 330 B. |
| M2 NUL handling | PASS | Located for spec text (escaped and raw), Python files (`f17.py:0:0`, the documented line 0), workspace, server and tool names. No 500. |
| M2 accepted capacity limits (cold start of a flood, fresh account per upload, busy host near the CPU limit) | INFORMATIONAL | Recorded in DECISIONS ("M2 verified (attempt 27)"). I did not re-measure them, and they are not counted against the gate. |
| `make lint` / `make test` | PASS | See above. |

Overall: **PASS.** Every M0, M1 and M2 item that is in scope passes on 1104fb1. M1-D4 and M1-V3 are deferred by the owner, not failed.

## Findings

1. **INFORMATIONAL: `make dev` has fixed ports.**
   - **What you'd see:** with another stack already on 8081/8082/3000, `make dev` cannot start the importer, the sandbox or the app.
   - **What's going wrong:** only the gateway port can be changed (`GATEWAY_ADDR`); the other three are written into the Makefile.
   - **How sure:** read in the Makefile. I ran the recipe with only the ports changed, and it worked.
2. **INFORMATIONAL: back-to-back walkthrough runs fail on the sign-up limit.**
   - **What you'd see:** running a walkthrough twice in a row fails with 401s.
   - **What's going wrong:** the production build allows only a few sign-ups per 10 seconds (HTTP 429 with `x-retry-after`). The walkthroughs sign up 2 users without waiting or retrying, so a quick second run fails on 401.
   - **Workaround:** wait about a minute between runs, or retry.
   - **How sure:** seen twice over HTTP. It is not a product defect.
3. **INFORMATIONAL: one Python import at a time per account.** A second concurrent Python import from the same account gets `502 busy`, which is the documented one-at-a-time rule and the documented 502-instead-of-429 status. This is why my concurrency races used creates and copies, not imports.
4. **INFORMATIONAL: a re-import near 20,000 tools can be refused.** `importTools` passes `incomingTools: parsed.definitions.length`, which also counts definitions that will be skipped because the name already exists. So re-importing a spec into a server near 20,000 tools would be refused with `server_too_large` instead of a report that lists every operation as skipped. Nothing is saved either way. I read this in the code and did not run it.
5. **INFORMATIONAL: GitHub's REST spec (14.6 MB) cannot be imported.** It is over the 10 MB request limit, so it gets 413 (confirmed with curl on an 11 MB body). This is a documented limit; such a spec has to be split.
6. **INFORMATIONAL: not run here.** Docker, Linux, gVisor and x86-64 (the daemon is not running); a UI click-through; floods at the 40-160 account scale. Postgres was 16.2 from `pgserver`, not 16.4.

## Item table

| Item | Result |
| --- | --- |
| M0-T1 | PASS |
| M0-T2 | PASS |
| M0-T3 | PASS |
| M0-D1 | PASS |
| M0-D2 | PASS |
| M0-V1 | PASS |
| M1-D1 | PASS |
| M1-D2 | PASS |
| M1-D3 | PASS |
| M1-D4 | NOT RUN (deferred by owner) |
| M1-V1 | PASS (API; UI pages load, no click-through) |
| M1-V2 | PASS |
| M1-V3 | NOT RUN (deferred with D4) |
| M2-D1 | PASS |
| M2-D2 | PASS |
| M2-D3 | PASS |
| M2-D4 | PASS |
| M2-V1 | PASS |
| M2-V2 | PASS |
| M2-V3 | PASS |
| M2 server limits + lock | PASS |
| M2 pool fairness (smoke) | PASS |
| M2 error size / NUL | PASS |
| make lint / make test | PASS |

VERDICT: PASS

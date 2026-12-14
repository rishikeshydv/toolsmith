# Verification: GATE-MVP-D1 (part b: M3, M4, M5) — attempt 1
Model: Claude Opus 5.5 (claude-opus-5-5, independent verifier)   Date: 2026-12-14   Commit: 1104fb1 (branch `mvp`)

## What this report covers

GATE-MVP-D1 says every M0–M6 item must still pass on the current commit. This report checks the **M3, M4 and M5** part. I did not build any of it, and I did not take the builder's notes as proof. Every result below comes from running something myself, unless the row says "read in code".

## How I tested

- **Clean copy.** `git archive 1104fb1` unpacked into `/tmp/gate-d1b/repo` (not a git checkout). The builder's worktree was not touched.
- **Model key.** The user's `.env` was copied into the copy's `app/.env` (and the repo root, where `scripts/test_M4_real_models.sh` looks), mode 600. Its value was never printed. Afterwards I searched every log, response, and database file for it: 0 hits (`run/leaks.out`, `probe/keyinlogs.py`). Both copies were deleted at the end.
- **My own stack** (`probe/start-stack.sh`): the app (`next dev`, PGlite on disk) on 9920, `scripts/test-upstream.mjs` on 9921, the importer on 9922, the real sandbox worker (macOS Seatbelt) on 9923, and the **real Go gateway binary** on 9924. Each run used fresh random `GATEWAY_TOKEN`, `VAULT_MASTER_KEY` and `BETTER_AUTH_SECRET`.
- **My probes** (in `/tmp/gate-d1b/probe/`): `m3m4.mjs`, `m4extra.mjs`, `m4procargs.mjs`, `chat.mjs`, `m5.mjs` (core, kept, defs, files, timeout), `m5deps.mjs`, `clients.sh`, `slowbody.mjs`, `leaks.py`. Their outputs are in `/tmp/gate-d1b/run/*.out`.
- **The builder's walkthroughs**, run one at a time on my ports: M3 on 9925–9926, M4 on 9925–9929, M5 on 9930–9934, and real models on 9935–9939. Only one `next dev` can run per app folder, so each ran with my stack stopped. A first real-model attempt failed to start for that reason; the rerun passed.
- **Machine:** macOS on Apple silicon (arm64). Load average was about 7–15 from other sessions.
- **Not available:** Docker Desktop is installed and its engine answers, but `docker run` is refused with "Sign in to continue using Docker Desktop. Membership in the [lgads] organization is required" (exit 125). No other Linux VM tool is installed. So **the Linux bubblewrap+seccomp tests were NOT RUN**. Also not run: real Postgres, gVisor, a real x86-64 Linux host, and a click-through of the UI in a browser.

## `make test` (run once, as asked)

**Result: exit 2, from one load-sensitive M6 timing test.** Out of my scope; see finding 1.

- Go: `ok` for both packages.
- Vitest: **491 of 492 passed**. The one failure was `test_M6_F24_a_server_of_files_at_the_end_of_deep_separate_folders_does_not_blow_up`. It asserts the run takes under 5,000 ms, and it took 5,816 ms with load around 12–15. Run alone straight afterwards, it passed in 2,962 ms.
- `make` stops at the first failing step, so the importer and sandbox suites did not run inside `make test`. I ran them by hand: importer **140 passed**; sandbox **70 passed, 6 skipped** (5 need the Linux backend, 1 needs the network).
- With `SANDBOX_TEST_NETWORK=1`, the network install test passes: `tests/test_deps.py` 17 passed.
- `tests/m5-publish.test.ts`: 17 of 17 passed.

## Results by item

| Item | Result | Check I ran and what came back | How sure |
| --- | --- | --- | --- |
| **M3-T1** visual builder (edit names, descriptions, inputs; remove tools) | PASS (API and tRPC; UI not clicked) | Create, edit (v2), remove and restore over REST all work (`m3m4.out`). The M3 walkthrough passed: 46 `ok`, `PASS: M3 walkthrough`. The tRPC router test that loads the real router passed in `make test`. | Ran it. I did not use the drag-and-drop UI in a browser. |
| **M3-T2** API key, bearer and basic auth | PASS | API key in a header, API key in the query string, bearer, and basic each got upstream **200** with the upstream's own "ok" text. A wrong bearer got the upstream's **401**. | Ran it, against `test-upstream.mjs`, which checks the exact credential. |
| **M3-T3** vault; definitions hold only a reference | PASS | The tool definition holds `secret:canary`, not the value. A raw key as `authRef` → 400. `?api_key=...` in the URL → 400. Neither the secret list nor the create response holds a value. | Ran it. |
| **M3-T4** weak-tool tips | PASS | A tool with the description "TODO" and an untyped input was saved (201) with 3 `warnings`. | Ran it. |
| **M3-D1** build and edit a working server without code | PASS | Built and edited through the API and form-shaped JSON. The edited, reverted, removed and restored tool still calls the upstream with 200. Walkthrough passed. | Ran it. No browser click-through (informational, finding 6). |
| **M3-D2** each auth type works against a test API that needs it | PASS | All four auth placements got 200, and a wrong credential got the upstream's 401 (see M3-T2). | Ran it. |
| **M3-D3** credentials only in the vault | PASS | **What I planted:** a unique canary as a bearer token, sent to `/echo`, which echoes it back in the headers. The call response shows `[redacted]`, never the canary. The canary was also absent from both models' chat replies, traces and stored chats. **Leak search** (`leaks.py`): 1,101 files, 79 MB (every log, every response body my probes received, the PGlite data folder including the WAL, Next's dev logs). It looked for 13 values (canary, 5 upstream credentials, Bob's secret, vault key, auth secret, gateway token, model key, 3 access keys), each in 6 spellings (raw, base64, base64url, URL-encoded, hex, UTF-16). **Only hits:** each access key once, in the single response that created it (by design, shown once). The M3 walkthrough's own on-disk database search also passed. | Ran it. PGlite only. |
| **M3-D4** every edit is a new version and can be reverted | PASS | Edit → v2. History lists v2 and v1. Revert to 1 → v3 with v1's content. Remove and restore both work. | Ran it. |
| **M4-T1 / M4-D1** call every tool directly | PASS | One server held 2 OpenAPI-imported tools and 8 Python tools. **All 10** were called through `POST /tools/{id}/call`, with no 5xx. `getItem` returned item `a b`; `createItem` sent its body; `add` → 42; `greet` → "hello gate". Hostile tools return a normal failed result, not a 500. M4 walkthrough: 51 `ok`, PASS. | Ran it. |
| **M4-T2 / M4-D2** Try Chat with at least two target models | PASS | **Real models**, with my own 4-step task (REST item lookup, bearer check, header echo of the canary, Python multiply): **claude-sonnet-5-5** answered 200, `end_turn`, 4.4 s, 4 tool calls, reply "42". **claude-haiku-5-5** answered 200, `end_turn`, 2.9 s, 4 tool calls, reply "42". The builder's `test_M4_real_models.sh` also passed: 22 `ok`, Sonnet in 2 steps, Haiku in 5. | Ran it, twice per model. Small token use. |
| **M4-T3 / M4-D3** trace has inputs, upstream request and response | PASS | For each model, the trace's REST requests equal the upstream's own `/__log` one for one: `/bearer,/echo,/items/gate-7` on both sides. Each entry carries the input, the request URL and method, and the status and response. The Python entry shows the function and its printed output ("multiplying 6 7"). The stored chat (`GET /chat/{runId}`) has the same trace and no canary. | Ran it. |
| **M4-T4 / M4-D4** Python tool cannot read files, reach the network, or read environment variables beyond what it is allowed | **PASS on the macOS dev backend; Linux (production backend) NOT RUN** | **macOS** (`sandbox-exec`, through the full app): each of these gave `PermissionError: Operation not permitted`: reading `/etc/passwd`, the app's `.env` holding the model key, my `env.sh` of secrets, the PGlite data, `~/.ssh`, `~/.zshrc`, and the app's `package.json`; TCP to the app on loopback; TCP to 1.1.1.1:443; writing to `/tmp`; and `subprocess`. `os.environ` holds only `__CF_USER_TEXT_ENCODING` and `LC_CTYPE`. A 40 s tool was stopped at 10 s. The documented macOS residual is confirmed too (finding 3). **Linux:** `scripts/test_sandbox_linux.sh` could not start a container (Docker sign-in enforced). `git diff --stat c3f928a 1104fb1 -- sandbox scripts/linux-sandbox-*.sh scripts/test_sandbox_linux.sh` is empty, so the sandbox is byte-for-byte the code that M4-6 passed on Linux. | macOS: ran it. Linux: not run by me; same code read by diff only. |
| **M5-T1** immutable versioned bundle (definitions plus secret references) | PASS | Publishing makes contiguous versions. An edit after publishing does not change the live answer until the next publish (v1 keeps answering `/items/v1`). Bundles hold `secret:` references only: the leak search found no credential in the database. | Ran it. |
| **M5-T1 (changed): only the newest 20 versions are kept** | PASS | 23 publishes → versions **4..23** kept (20), live 23. Rollback to dropped v3 → **404** `version 3 not found (only the newest 20 published versions are kept)`. Rollback to v4 → 200, and the gateway answers from v4. Publishing while on v4 → v24 live, v4 dropped, still 20 kept. | Ran it. |
| **M5-T2** shared Go gateway at `/<server-id>/mcp` on the official SDK | PASS | The real binary from `gateway/`. The endpoint is `http://127.0.0.1:9924/<id>/mcp`. `initialize`, `tools/list` and `tools/call` work. Hardening checks: a JSON-RPC batch → **400**; a request whose body never finishes is closed at **30.0 s** (with a 401). | Ran it. |
| **M5-T3** adapters: REST and the Python sandbox | PASS | REST `check` → `HTTP 200 {"ok":"bearer"}`, using the vault credential. Python `add(40,2)` → 42. `add(1.5,2)` → `isError` "a: must be integer", so arguments are validated. | Ran it. |
| **M5-T4** pinned Python dependencies at publish | PASS (documented deviation: read-only package folder, not a container image) | Refused (400): `idna>=3`, `idna==3.*`, `--index-url`, a newline-injected `--extra-index-url`, `name @ url`, and a Cyrillic look-alike name. `idna==3.7` accepted. Publish 201. Through the gateway, the tool imports idna **3.7** and returns `xn--bcher-kva.de`. `pyyaml==5.3.1` (no wheel) → publish **400** `invalid_requirements` "Wheels are required…", and the live version keeps working. | Ran it (needs the network; it was available). |
| **M5-T5** rollback by pointing at an earlier version | PASS | See M5-D4. | Ran it. |
| **M5-T5 (changed): rollback runs under the server lock** | PASS | `rollbackServer` takes `SELECT … FOR UPDATE` on the server row, then checks the version and updates `live_version` in one transaction (read in `publish-service.ts`). 25 rounds of a publish racing a rollback to the oldest kept version: the endpoint was never on a missing version, `tools/list` was always 200, no 500. | Ran it and read the code. PGlite only. |
| **M5-T6** per-server access keys | PASS | The key has the `tsk_` + 43 character form, is shown once, is not in the key list, and is revocable (see D3). | Ran it. |
| **M5 (changed): definitions limited to 12 MB** | PASS | 13 tools of about 900 KB saved; the 14th → **400** `server_too_large` "this change would take the server over 12 MB of tool definitions (all versions count)". An update over the limit is refused and history stays at 1 version. That server publishes, and the gateway lists all 13 tools and calls one (0.37 s total). | Ran it. |
| **M5 (changed): Python call file selection (200 files, 10 MB) and `too_many_files`** | PASS | **Small server:** a dispatcher that loads a module by a name given at call time (`importlib.import_module("plug_x")`) → 42, because every file is sent. **Server of 245 files:** a tool that imports `helper` → 42 in the playground and the gateway (only its used files are sent). A tool that `os.walk`s its folder → playground **400** `too_many_files` "this tool uses 245 Python files (1 MB), and at most 200 files and 10 MB can run in one call; split the server…". At the gateway the same message comes back as a tool error (HTTP 200, `isError`), not a 500. | Ran it. The 10 MB byte edge was read in code, not run (the 10 MB server-file limit keeps a server within it). |
| **M5 timeouts** | PASS | A 60 s Python tool through the gateway → `isError` "Timeout: the tool did not finish within 10 s", after 10.0 s. The gateway's read timeout closes a stalled body at 30 s. | Ran it. |
| **M5-D1** publish gives a working endpoint without deploying anything per server | PASS | Three servers published (REST, Python from files, second workspace), plus an OpenAPI-imported server and a pinned-deps server. Each answered right after publishing. Gateway PID 22562 was the same before and after, with no child processes. | Ran it. |
| **M5-D2** two reference clients connect, list and call | PASS | **Official Go SDK client** (`gateway/cmd/mcpclient`): listed `check which` and `add nap`; called `check` → `HTTP 200 {"ok":"bearer"}` and `add` → 42; another server's key → 401. **MCP Inspector CLI 1.0.7**: listed both servers, called `check` (no error) and `add` → 42; a wrong key → exit 1. M5 walkthrough: 54 `ok`, PASS. | Ran it. |
| **M5-D3** calls without a valid key are refused | PASS | **401** for each of: no key, an empty key, a malformed key, a random well-formed key, another workspace's server key, another server's key in the same workspace, the gateway token used as a key, a revoked key (refused on the very next request), and an unknown server id (byte-identical 401 body). The upstream saw **0** requests from the refused calls. | Ran it. |
| **M5-D4** rollback switches the answering version with no failed calls | PASS | 20 concurrent clients for 20 s, rolling back between v1 and v2 every 150 ms (82 switches): **3,173 calls, 0 failed**, 1,538 answered by v1 and 1,635 by v2, nothing else. Rollback to 99 → 404 naming the 20 kept versions. Rollback with `0`, `-1`, `"1"`, `1.5` or `null` → 400. Another workspace's rollback → 404. | Ran it. |
| **M5-D5** one server cannot reach another's tools or secrets | PASS | A's key on B's endpoint → 401. B's tool name on A's endpoint → JSON-RPC -32602 "unknown tool". Both workspaces had a secret named `api`: B's call used B's value (upstream 401) and A's used A's (200). Another user calling A's tool id → 404. B's Python sandbox can see no other files and has no network (M4-D4 rows). | Ran it. |

## Findings

**1. INFORMATIONAL: `make test` failed once on a load-sensitive M6 timing test (out of this report's scope).**
- **What you'd see:** `make test` exits 2. Vitest reports 491 of 492 passed. The failure is `test_M6_F24_…_does_not_blow_up` with "expected 5816 to be less than 5000".
- **What's going wrong:** the test checks that a 120,000-file used-file pass finishes in under 5 s of wall-clock time. This machine was busy (load average about 12–15), so it took 5.8 s. Because `make` stops at the first failing step, the importer and sandbox suites were also skipped in that run.
- **Who it affects:** whoever runs `make test` on a loaded machine. It is not a product defect.
- **How sure:** I ran the test alone right after: it passed in 2.96 s. I ran the importer suite (140 passed) and the sandbox suite (70 passed, 6 skipped) by hand. This is M6; the other part of the gate should weigh it.

**2. INFORMATIONAL (NOT RUN): the Linux sandbox tests could not run.**
- **What you'd see:** `scripts/test_sandbox_linux.sh` stops at once with "Sign in to continue using Docker Desktop. Membership in the [lgads] organization is required" (exit 125).
- **What's going wrong:** this is not a problem in the code. Docker's engine is running, but the machine's administrators require a Docker sign-in before any container can start. No other Linux VM is installed.
- **What it means:** bubblewrap and the seccomp filter (M4-D4's production backend) were not exercised in this run. Mitigation, checked by reading only: `sandbox/` and the three Linux scripts are unchanged since c3f928a, the commit M4-6 verified on Linux. Also never run, here or in earlier rounds: gVisor, and the x86-64 filter on a real x86-64 kernel. Not run here: real Postgres.
- **How sure:** the error was seen directly; the "unchanged" claim comes from an empty `git diff --stat`.

**3. INFORMATIONAL (documented, accepted): on the macOS dev backend a tool can read other processes' environments.**
- **What you'd see:** a Python tool calling `sysctl(KERN_PROCARGS2, pid)` on the app, gateway or sandbox process gets back their environment. My probe reported only which variable *names* were present: `VAULT_MASTER_KEY=`, `GATEWAY_TOKEN=`, `BETTER_AUTH_SECRET=`. No value was printed.
- **What's going wrong:** Seatbelt cannot block that sysctl for processes run by the same user. DECISIONS (M4 first verification, F1) records this. As a result, the macOS backend refuses to run unless `SANDBOX_ALLOW_DEV_MACOS=1` is set, and it is for development only. Production is the Linux backend (finding 2).
- **Who it affects:** only someone running tool code on the macOS dev backend with other people's tools. Not a deployment.
- **How sure:** I reproduced it on 3 processes.

**4. INFORMATIONAL (accepted by the owner): F21 and F22.** These are the page-cache timing channel and the inotify/futex live signalling between calls on the same Linux host. I did not test them; Linux could not run (finding 2). They are listed as accepted residuals in DECISIONS (2026-12-14).

**5. INFORMATIONAL, cosmetic:** an argument error repeats itself: "a: must be integer (a: must be integer)". It was already noted in M5-1.

**6. INFORMATIONAL: the UI was not clicked through.** M3-D1 and the M3 verification step ("builds a server from scratch in the UI") were checked through the same REST service, the walkthrough, and the tRPC router test. No browser session was run.

## Summary table

| Item | Result |
| --- | --- |
| M3-T1 | PASS |
| M3-T2 | PASS |
| M3-T3 | PASS |
| M3-T4 | PASS |
| M3-D1 | PASS |
| M3-D2 | PASS |
| M3-D3 | PASS |
| M3-D4 | PASS |
| M4-T1 | PASS |
| M4-T2 | PASS |
| M4-T3 | PASS |
| M4-T4 | PASS (macOS); Linux NOT RUN |
| M4-D1 | PASS |
| M4-D2 | PASS (Sonnet 5.5 and Haiku 5.5, real API) |
| M4-D3 | PASS |
| M4-D4 | PASS (macOS dev backend); Linux bubblewrap+seccomp NOT RUN (Docker sign-in enforced; code unchanged since M4-6) |
| M5-T1 (incl. 20 kept versions) | PASS |
| M5-T2 | PASS |
| M5-T3 | PASS |
| M5-T4 | PASS |
| M5-T5 (incl. rollback lock and 20-version error) | PASS |
| M5-T6 | PASS |
| M5 12 MB definitions limit | PASS |
| M5 file selection / `too_many_files` | PASS |
| M5 timeouts | PASS |
| M5-D1 | PASS |
| M5-D2 | PASS |
| M5-D3 | PASS |
| M5-D4 | PASS |
| M5-D5 | PASS |
| `make test` | FAIL once on an M6 timing test (load); passes alone; informational for this scope |
| Linux sandbox tests | NOT RUN |
| Postgres, gVisor, real x86-64 | NOT RUN |

Findings: 1 INFORMATIONAL, 2 INFORMATIONAL (NOT RUN), 3 INFORMATIONAL, 4 INFORMATIONAL, 5 INFORMATIONAL, 6 INFORMATIONAL. No BLOCKING finding: no item failed its Done-when or Plan text, and no ordinary use gave a 500, a hang, a wrong result or a leaked credential.

VERDICT: PASS (for M3, M4 and M5, with Linux sandbox execution NOT RUN in this attempt; see finding 2)

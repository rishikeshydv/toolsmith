# GATE-MVP-D2 verification: newcomer from spec + Python files to live MCP endpoints

Verifier: independent agent, acting as a developer new to Toolsmith.
Code: commit `1104fb1` (branch `mvp`), unpacked with `git archive` into `/tmp/d2verify/src` (the builder's worktree was not touched).
Date: 2026-12-14. Machine: macOS (arm64), Node 24.19, pnpm 11.22, Go 1.27.1, uv 0.12.5, system `python3` 3.9.6.
Driven through: **the real UI in Chrome** (claude-in-chrome) for sign-up, workspace, secret, server, both imports, tool editing, "Try it", Try Chat (both models), security score fix, publish, access key and rollback. The documented REST API was used for one tool removal (`DELETE /api/v1/tools/{id}`) and to download the export (sign-in + export URL that the UI's Export link points to). MCP clients: `gateway/cmd/mcpclient` (Go, through the gateway) and `scripts/mcp-stdio-client.mjs` (export over stdio).

Docs used: `README.md`, `.env.example`, `docs/security-score.md`, the export's own `README.md`, and the usage header comments of the two client programs (the README does not mention them). I did **not** open `docs/DECISIONS.md`, `docs/plans`, `docs/handoff` or earlier verification reports at any point. I read part of the exported `server.js` once to diagnose a failure (finding D4).

## Result in one paragraph

The whole path worked end to end. A 102-operation public OpenAPI spec (PokéAPI) and the repo's three Python fixture files became 113 tools plus one hand-built REST tool using a vault credential; tools were called in the playground (REST, credentialed REST, Python), Try Chat worked with both offered models (Claude Haiku 5.5 and Claude Sonnet 5.5) calling REST, credentialed and Python tools; the security score moved from 66.8 (D) to 83.6 (B) after one fix; the server was published, an access key made, the Go MCP client listed 114 tools and called REST, credentialed and Python tools through the Go gateway; a second version was published and rolled back with visible effect; the Node.js export installed and answered over stdio and HTTP. Active time was about **11 minutes** of wall clock. No step was impossible, but two problems cost real time and would cost a human more: the `.env` the docs point to is not the one the app reads (D1), and fixing that while the app runs silently breaks every stored secret (D2).

## Timed log (Unix seconds, wall clock)

| Step | Start | End | Seconds | What happened |
| --- | --- | --- | --- | --- |
| 0. Clean copy, read README, `.env.example`, `security-score.md`; fetch a spec | 1797276810 | 1797276848 | 38 | No fixture spec has 20+ operations (largest is 4), so I used the public PokéAPI spec (OpenAPI 3.1, 102 operations, 325 KB) |
| 1a. `make install` | 1797276848 | 1797276860 | 12 | Exit 0. Package caches were warm; a cold machine will take minutes |
| 1b. Where does the API key go? | 1797276860 | 1797276880 | 20 | README never says; root `.env.example` says "Copy to .env"; I followed it (root `.env`) |
| 1c. `make dev`, app answers 200 | 1797276880 | 1797276888 | 8 | All four services up. Log shows a harmless-looking Edge Runtime warning about `process.exit` in `src/instrumentation.ts` |
| 2. Sign up, create workspace, add bearer secret (UI) | 1797276888 | 1797276951 | 63 | Smooth |
| 3a. Create server, import OpenAPI (UI file chooser) | 1797276951 | 1797277010 | 59 | "102 tool(s) created, 0 skipped". About 25 s of this was my browser-automation workaround for handing the file to the page, not product time |
| 3b. Import 3 Python files (UI) | 1797277010 | 1797277047 | 37 | "11 tool(s) created, 6 skipped", each skip with a clear reason |
| 4a. Hand-built REST tool with vault secret; Try it x3; edit a tool (new version) | 1797277047 | 1797277145 | 98 | `check_bearer_auth` → 200, token shown as `[redacted]`; `pokemon_retrieve` → 200; `slugify` (Python, sandbox "seatbelt") → 200; `slugify` description saved as v2 |
| 4b. Try Chat | 1797277145 | 1797277270 | 125 | Chat config said `configured: false` (D1). Copied the key file to `app/.env`; Next reloaded it, chat became configured. Haiku chat: `slugify` ok, `check_bearer_auth` **failed: secret could not be decrypted** (D2). Replaced the secret value on the Secrets page, playground call 200 again. Sonnet chat: `check_bearer_auth` ok + `price_with_tax` (Python) ok. About 70 s of this step was D1 + D2 |
| 5. Security score | 1797277270 | 1797277310 | 40 | 66.8 % D. Biggest finding: `fetch_title.url` (−16.7, Tool Behavior Constraints, checklist link resolves to SlowMist section). Set the input to custom JSON with a `pattern` and `maxLength`, saved → **83.6 % B** on the server page and `GET .../security-score` |
| 6. Publish, key, MCP client via gateway, rollback | 1797277310 | 1797277400 | 90 | v1 live (114 tools) at `http://localhost:8080/<server>/mcp`; key made (shown once); built `cmd/mcpclient` (1 s); `list` → 114; `slugify`, `check_bearer_auth` (token redacted), `berry_firmness_retrieve`, all ok; wrong key → 401. Removed `restock`, published v2 (113): client list 113, `restock` → unknown tool. "Make live" on v1: list 114, `restock` → `true` |
| 7. Export and run | 1797277400 | 1797277460 | 60 | Zip 27,832 bytes; `npm install` 3 s; `.env` filled as its README says. First Python call failed with "the tool stopped without a result" (D4, system Python 3.9); set `PYTHON` in `.env` to a 3.12, then stdio: list 113, `slugify`, `check_bearer_auth` (redacted), `berry_firmness_retrieve` ok; HTTP mode on port 9965: list 113, `word_count` ok, wrong token → 401 |
| Cleanup | 1797277460 | 1797277506 | 46 | Stopped `make dev` (its process group), helper server and export; ports 3000, 8080, 8081, 8082, 9961, 9965 free; copied `.env` files and cookie jar deleted |

**Total active time: 650 s ≈ 11 minutes** (step 0 to the end of step 7), plus under a minute of cleanup.

Where the time went: tools and chat 37 %, imports 15 %, publish/client/rollback 14 %, setup and install 12 %, account/secret 10 %, export 9 %, score 6 %. Time lost to problems: about 70 s on D1 + D2, about 20 s on D4, about 40 s finding out how to run an MCP client (D3), and about 25 s on my own browser-automation file hand-off (not a product issue).

## Could a real newcomer finish within 1–2 days?

Yes, comfortably. My run took 11 minutes; it was fast because I read and click at machine speed, the package caches were warm, and I already had an Anthropic API key. A human newcomer would plausibly need **2–4 hours**: about 30–60 minutes to install Node/pnpm/Go/uv on a fresh machine and run a cold `make install`, 30 minutes reading, an hour working through the UI, and up to an hour if they hit D1 + D2 and have to work out why their secret "could not be decrypted". That is still far under one day.

What would add time in real life, none of which is a Toolsmith defect: getting an Anthropic API key approved (minutes to days in a company), getting a real API credential for the company API, a messy company spec (Swagger 2.0 is refused and would need converting; a spec with hundreds of operations leaves a long security-score list that is fixed one input at a time), Python code that relies on third-party packages (needs exact pins), and stock macOS shipping Python 3.9 (the export needs 3.10+).

## Documentation and UX gaps, ranked by the time they cost

1. **Where the API key goes (D1, D2).** README lists `ANTHROPIC_API_KEY` but not where to put it; the root `.env.example` says copy to `.env` at the root, which the app never reads. The working place (`app/.env`) is a Next.js convention a newcomer has to know. Fixing it while the app runs then silently breaks every saved secret (D2). Cost here about 70 s; for a human easily 15–60 minutes.
2. **README stops at M4.** Nothing in README about Publish, the gateway endpoint URL, access keys, versions and "Make live" (rollback), Python packages, Export, the security score (`docs/security-score.md` is not linked from README), or which MCP client to use. `gateway/cmd/mcpclient` and `scripts/mcp-stdio-client.mjs` exist but are only described in their own source comments. The UI makes Publish/Export discoverable, and the Publish page shows a ready client config, so this cost me about 40 s; a human would spend longer finding a client to test with.
3. **Export with an old Python (D4).** Stated in the export README (3.10+), but the failure says only "the tool stopped without a result". About 20 s for me (I read `server.js`); a human could lose much more.
4. **Security score fixes are one input at a time.** With 102 imported operations nearly every input is flagged (216 findings, the page shows 20 "and 196 more"); restricting an input means switching it to "custom (JSON)" and writing schema by hand. No time lost in this run (I fixed the biggest item), but a newcomer aiming for an A has hours of clicking.
5. **Stale sentence in README M3 section:** "Python tools cannot be called yet; the sandbox comes in M4." Confusing but cost no time.

## Defects

No **BLOCKING** defect: every step in the brief was completed with documented means. D1 is a documented instruction (`.env.example`) that does not work; I classify it as informational under this gate's definition only because the README's own documented route (setting `ANTHROPIC_API_KEY` in the environment of `make dev`) works. A stricter reader may count it as blocking.

**D1 (INFORMATIONAL, high): the documented `.env` location is not read.**
- What you'd see: after `cp .env.example .env` at the repo root and filling in the key, Try Chat says no key is configured and `GET /api/v1/chat/config` returns `"configured": false`.
- What's going wrong: `make dev` runs `next dev` inside `app/`, and Next.js only loads `.env` from its own folder (`app/`). The root `.env.example` (and `.gitignore`) point to a root `.env` that nothing loads. Copying the same file to `app/.env` made it work (`"configured": true`, Next logged "Reload env: .env").
- Who it affects: everyone setting up Try Chat by following `.env.example`. Workaround: put the file in `app/.env`, or export `ANTHROPIC_API_KEY` before `make dev`.
- How sure: observed by running it once; confirmed the fix once.

**D2 (INFORMATIONAL, high): changing `.env` while `make dev` runs breaks every stored secret.**
- What you'd see: a tool that worked a minute earlier now fails with 500 `secret_unreadable`: "the stored secret 'httpbin-bearer' could not be decrypted (wrong VAULT_MASTER_KEY, or the stored data was damaged)". Try Chat shows the same failure (the model even repeated it).
- What's going wrong: without `VAULT_MASTER_KEY` the app makes a temporary key at start. When Next reloads env, the app's code is re-evaluated and makes a new temporary key, but the in-memory PGlite database survives the reload, so the old encrypted secrets no longer match. The dev log printed the "using a temporary key" warning again at that point.
- Who it affects: anyone on the default in-memory dev setup who edits `.env` (which D1 pushes people to do) or triggers a similar reload. Workaround: replace each secret's value on the Secrets page, set `VAULT_MASTER_KEY`, or restart (which loses all data anyway).
- How sure: observed once and fixed by replacing the value; the mechanism comes from the repeated log warning and the error text, not from reading code.

**D3 (INFORMATIONAL): README does not cover M5/M6 features or the MCP clients.** See gap 2.

**D4 (INFORMATIONAL): exported Python tools fail with an unhelpful message on Python < 3.10.**
- What you'd see: `call slugify` on the export answers "the tool stopped without a result".
- What's going wrong: the export runs `python3 -I -S -B -X utf8 __toolsmith_harness__.py` with stdout/stderr ignored; macOS's `/usr/bin/python3` is 3.9.6, below the README's 3.10 requirement, and the harness dies without writing `result.json`. The message does not mention the version. Setting `PYTHON=` (documented in `.env.example`) to 3.12 fixed it.
- Who it affects: stock macOS users running an export with Python tools.
- How sure: ran it, then read the runner in `server.js` to find why.

**D5 (INFORMATIONAL): a Python tool with a `date` parameter is imported though it cannot work as written.** `next_weekday(day: datetime.date)` becomes a tool; calling it through the gateway gives `AttributeError: 'str' object has no attribute 'weekday'`. README does say dates arrive as text, but the import report gives no warning. Fixture behaviour; ran once.

**D6 (INFORMATIONAL): the export is taken from the current draft, not the live version, and the UI does not say so.** After rolling back to v1 (114 tools live), Export produced 113 tools (the draft without `restock`). This may be intended; the Export link gives no hint either way. Observed once.

**D7 (INFORMATIONAL): long-tail security findings cannot be fixed in bulk** (see gap 4).

**D8 (INFORMATIONAL): noisy dev log.** Every compile prints an Edge Runtime warning about `process.exit` in `src/instrumentation.ts`; a newcomer may think startup failed.

**D9 (INFORMATIONAL): `make dev` ports are fixed** (3000, 8080, 8081, 8082) and README documents no way to change the app or gateway port, so I could not move them into 9960–9999. They were free here.

## Not checked

- Cold install time on a fresh machine (caches were warm).
- Token use per Try Chat message with 114 tools offered (each model call carries every tool schema); I sent only one message per model.
- Docker path, Linux sandbox, Postgres, persistence across restarts.
- The tool editor's Library drag-and-drop and restore.

VERDICT: PASS

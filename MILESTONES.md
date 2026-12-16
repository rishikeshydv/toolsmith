# MILESTONES.md — Toolsmith (Make MCP)

Toolsmith is a platform for developers to **build MCP servers faster, then scale with them**: import an OpenAPI spec or Python files, shape tools visually, test them with a real model, and publish a live MCP endpoint or export a Node.js project.

This file is the build plan for coding agents. It has two phases (MVP, then Production), each split into milestones. Every milestone has a **Plan**, a **Done when** checklist, and a **Verification** step run by a separate verifier agent.

---

## Status

| Milestone | Title | Status |
| --- | --- | --- |
| M0 | Decisions | Verified |
| M1 | Foundation | Verified for D1-D3 (attempt 3, commit f1e6b4e; see docs/verification/M1-3.md); D4 deferred by owner |
| M2 | Import | Verified (attempt 27, commit f6f80a0; see docs/verification/M2-27.md) with the capacity limits recorded in docs/DECISIONS.md: the cold start of a flood, a fresh account per upload, and a busy host refusing a valid large spec near the parser's limit |
| M3 | Shape and auth | Verified (attempt 13, commit 81b12fe; see docs/verification/M3-13.md and the capacity limit recorded in docs/DECISIONS.md) |
| M4 | Playground (Try Chat) | Verified (attempt 6, commit before f59605a; every fix confirmed by docs/verification/M4-6.md; the two remaining findings F21 and F22 accepted by the owner as documented residuals, see docs/DECISIONS.md) |
| M5 | Publish to a live endpoint | Verified (attempt 1, commit c383a9e; see docs/verification/M5-1.md; gateway hardening of its F1-F3 came after, see docs/DECISIONS.md) |
| M6 | Export and security score | Verified (attempt 17, commit 5674443; see docs/verification/M6-17.md) with the limits and known differences recorded in docs/DECISIONS.md and docs/security-score.md: server size limits (5,000 files, 20,000 tools, 12 MB definitions, 10 MB files, 20 kept versions), score/export taking about 3 s on a server at the limits, and two intended differences between live calls and exports |
| GATE-MVP | MVP exit gate | Verified (commit 1104fb1; see docs/verification/GATE-MVP-D1-a.md, -b, -c and GATE-MVP-D2.md) with the limits recorded in docs/DECISIONS.md |
| M7 | Suggested tools (model-assisted import) | Verified by an independent verifier (attempt 1, docs/verification/M7-verification-attempt1.md; three minor findings left, see handoff) |
| M8 | MCP upstreams | Verified by an independent verifier (attempt 3, docs/verification/M8-verification-attempt3.md: D1-D6 pass). Three small credential-guard fixes were made after that verdict (B9, B7, B2) and have tests but no second look. |
| M9 | Importer readiness | Verified by an independent verifier (attempt 3, docs/verification/M9-verification-attempt3.md: D1 passes as a static, conservative check; D2-D5 pass). The leftovers it listed were fixed after that verdict, with tests but no second look. |
| P1 | Multi-tenant hardening | Not started |
| P2 | Governance | Not started |
| P3 | Execution breadth | Not started |
| P4 | Scale features | Not started |
| P5 | Launch readiness | Not started |
| P6 | Coding-agent tools | Not started (starts after P1 and P2; plan: docs/plans/P6.md) |
| GATE-PROD | Production gate | Not started |

Allowed statuses: `Not started` · `In progress` · `Ready for verification` · `Verified`. Only the verifier's passing report moves a milestone to `Verified`.

---

## Rules for the builder agent

1. **One milestone at a time, in order.** Do not start a milestone until the one before it is `Verified`. Never skip ahead to a later milestone's features.
2. **Plan first.** Before writing code, write `docs/plans/<ID>.md`: the approach, files to touch, and how each Done-when item will be tested. Then build.
3. **Every Done-when item gets an automated test** where one is possible. Reference the item ID in the test name (for example `test_M2_D1_every_path_becomes_a_tool`).
4. **Stay in scope.** Each milestone lists what is out of scope. Do not build it early.
5. **Never mark your own work done.** When you believe every Done-when item is met, set the status to `Ready for verification` and write `docs/handoff/<ID>.md` with: what was built, how to run it, how to run the tests, and the URLs and credentials for the test environment (never production secrets).
6. **Do not guess on open decisions.** If something in the "Open decisions" list blocks you, stop and ask.
7. **Keep `docs/DECISIONS.md` current.** Record each technical decision with a one-line reason.

## Rules for the verifier agent

- Runs in a **fresh context**, preferably on a **different model** from the builder, so it does not share the builder's blind spots.
- Receives only: this file, the repository, and the running test environment. It does **not** read the builder's plans, handoff notes or claims of success except to find run instructions.
- Checks **every** Done-when item itself: runs tests, calls endpoints, reads code, tries to break things.
- Returns a report in `docs/verification/<ID>-<n>.md`, using the format below.
- Any FAIL sends the milestone back to the builder with the evidence. The milestone is `Verified` only on a report where every item is PASS.

### Verification report format

```markdown
# Verification: <ID> — attempt <n>
Model: <verifier model>   Date: <date>   Commit: <git sha>

| Item | Result | Evidence |
| --- | --- | --- |
| M2-D1 | PASS | `pytest -k M2_D1` → 14 passed; checked 3 tools by hand against petstore.yaml |
| M2-D2 | FAIL | `utils.py::parse_rows` has a typed signature but no tool was created (see log excerpt) |

Overall: FAIL (1 of 4 items failed)
Notes for the builder: <what to fix, with repro steps>
```

### Verifier prompt (paste into the verifier agent)

```text
You are the independent verifier for milestone <ID> of Toolsmith.
Read MILESTONES.md, find milestone <ID>, and check every item under "Done when"
and every step under "Verification". Do not trust any claim that the work is done:
run the tests yourself, call the endpoints, read the code, and try to break it.
Ignore docs/plans and docs/handoff except for instructions on how to run things.
For each item return PASS or FAIL with concrete evidence (commands and their output,
file paths and lines, logs, screenshots). Write the report to
docs/verification/<ID>-<n>.md in the format given in MILESTONES.md.
A single FAIL means the milestone fails. Do not fix the code yourself.
```

---

## Architecture decisions already agreed

These are settled. Build to them.

- **Languages:**
  - **Gateway: Go** (decided), using the official MCP Go SDK (`github.com/modelcontextprotocol/go-sdk`).
  - **Toolsmith app (builder UI + backend API): TypeScript** (proposed; confirm in M0). Shares tool-definition types with the UI and the Node.js export.
  - **Python import parsing: a small Python service** (proposed; confirm in M0), using Python's own `ast` module to read functions, type hints and docstrings.
  - Sandboxed execution (Python now; CLI and JavaScript in P3) runs in **separate isolated workers**, never inside the gateway process.
- **Toolsmith app** is an ordinary hosted SaaS: a web builder UI, a backend API and a database for workspaces, servers, tool definitions, versions and the registry.
- **Tool definition** is the core unit: name, description, input schema, execution type, auth reference. Every source (OpenAPI, Python) becomes tool definitions in one registry.
- **Publishing** freezes a server into an immutable, **versioned bundle**: its tool definitions plus **references** to secrets in the vault, never the secrets themselves.
- **One shared, multi-tenant gateway** serves every published server. No per-server deployment. Each server gets its own endpoint in the form `https://gateway.<domain>/<server-id>/mcp`.
- On each call the gateway loads the server's live version, then routes the call to the adapter for the tool's execution type.
- **Rollback** = point the endpoint at an earlier version.
- **Python tools**: imported from files or a repo; each public function becomes a tool from its name, type hints and docstring. At publish, a container image is built with the server's pinned dependencies; each call runs isolated in a sandbox.
- **Export** produces a ready-to-run Node.js MCP server project that reads credentials from environment variables.
- **Credentials** live only in an encrypted secrets vault. They never appear in tool definitions, logs, API responses, traces or exports.

## Open decisions

Resolve with a human before the milestone that needs them. Record the answers in `docs/DECISIONS.md`.

| ID | Decision | Needed by |
| --- | --- | --- |
| OD-1 | Rest of the stack: confirm TypeScript for the app and Python for import parsing; pick frameworks, database, cloud and deploy target (gateway language is decided: Go) | M0 |
| OD-2 | Sandbox technology for Python (and later CLI and JavaScript) execution | M0 |
| OD-3 | Which target models Try Chat supports at launch (at least two) | M4 |
| OD-4 | Which MCP clients count as reference clients for endpoint checks (at least two) | M5 |
| OD-5 | MCP specification version to pin, and the transport (for example Streamable HTTP) | M5 |
| OD-6 | Python tools: existing scripts only, code written inside Toolsmith, or both | M2 |
| OD-7 | Gateway availability and latency targets, and the load-test profile | P1 |
| OD-8 | Product name: Toolsmith or Make MCP | P5 |

---

# Phase 1 — MVP

**Goal:** prove the build-faster loop end to end on two sources, OpenAPI specs and Python files: import → shape → test → publish to a live MCP endpoint, or export.
**Out of scope for all of Phase 1:** CLI, database, JavaScript, GraphQL, webhooks and visual-flow tools; OAuth 2.0; context-aware execution; the policy engine; composition; marketplace; self-healing.

## M0 · Decisions

**Plan**
- M0-T1: Propose options for the open parts of OD-1 and for OD-2 with trade-offs; a human picks. Go for the gateway is already decided.
- M0-T2: Record the choices in `docs/DECISIONS.md`, including "Gateway: Go — network-heavy multi-tenant proxy, Tier 1 official MCP SDK".
- M0-T3: Scaffold the repository with one folder per service (for example `app/`, `gateway/`, `importer-python/`, `sandbox/`): lint, format and test runner for each language, and a README with run instructions.

**Done when**
- [ ] M0-D1: OD-1 and OD-2 are decided and recorded with reasons.
- [ ] M0-D2: A fresh clone runs `install`, `test` and `dev` with the commands in the README.

**Verification**
- Clones the repository fresh and runs the README commands exactly as written.

## M1 · Foundation

**Plan**
- M1-T1: Web app shell: builder UI, backend API, database.
- M1-T2: Sign-up, sign-in, and a workspace per team.
- M1-T3: Tool definition schema (name, description, input schema, execution type, auth reference) with validation.
- M1-T4: Tool registry: workspaces hold servers, servers hold tools; every save creates a new version.
- M1-T5: CI that runs tests on every change and deploys to staging.

**Done when**
- [x] M1-D1: A user can sign up, create a workspace and create an empty server.
- [x] M1-D2: Tool definitions can be created, read, updated and listed via the API; each update creates a new version.
- [x] M1-D3: Invalid tool definitions are rejected with a clear error.
- [ ] M1-D4: CI runs the test suite on every change and deploys to staging.

**Verification**
- Signs up as a new user on staging and walks workspace → server → tool through the UI and the API.
- Sends malformed tool definitions and confirms each is rejected.
- Reads CI history to confirm tests run and staging deploys on change.

**Out of scope:** importers, auth to upstream APIs, the gateway.

## M2 · Import

**Plan**
- M2-T1: OpenAPI import: paste or upload a spec; each path becomes a tool with name, description and input schema.
- M2-T2: Python import: upload files or point at a repo; each public function becomes a tool from its name, type hints and docstring.
- M2-T3: Import report: tools created, items skipped and why.
- M2-T4: A fixture set of real-world OpenAPI specs and Python files under `fixtures/`.

**Done when**
- [x] M2-D1: Every path in each fixture spec becomes a tool with a valid input schema.
- [x] M2-D2: Every typed public function in each fixture Python file becomes a tool with a valid input schema.
- [x] M2-D3: An invalid spec or file shows where it fails, and nothing is half-imported.
- [x] M2-D4: The import report lists every skipped item with a reason.

**Verification**
- Runs import on the fixture set **and** on at least one spec and one Python file not in the fixtures.
- Compares created tools against the source by hand: names, parameters, types, required fields.
- Feeds in broken inputs and confirms clean failures with no partial imports.

**Out of scope:** executing the imported tools (M4, M5).

## M3 · Shape and auth

**Plan**
- M3-T1: Visual builder: drag-and-drop tools onto a server; edit names, descriptions and inputs; remove tools.
- M3-T2: Upstream auth, configured visually: API key, bearer token, basic auth.
- M3-T3: Secrets vault: credentials encrypted at rest; tool definitions store only a reference.
- M3-T4: Flag weak tools while editing (missing description, untyped input).

**Done when**
- [x] M3-D1: A user can build and edit a working server without writing code.
- [x] M3-D2: Each auth type works against a test API that requires it.
- [x] M3-D3: No credential appears anywhere except the vault: not in the database outside it, tool definitions, logs or API responses.
- [x] M3-D4: Every edit is saved as a new version and can be reverted.

**Verification**
- Builds a server from scratch in the UI, edits it, then reverts an edit.
- Calls a test API with each auth type.
- Plants a unique test secret, then searches the database, logs and API responses for it; it must appear only in the vault.

**Out of scope:** OAuth 2.0 (P3).

## M4 · Playground (Try Chat)

**Plan**
- M4-T1: Direct mode: call any tool with hand-entered inputs and see the output or error.
- M4-T2: Try Chat: pick a target model (OD-3), chat with it, and let it call the server's tools.
- M4-T3: A call trace for every turn: chosen tool, inputs, upstream request, response, duration.
- M4-T4: Python tools run in the sandbox (OD-2) with the same isolation they will have after publishing.

**Done when**
- [x] M4-D1: Every tool on a server can be called directly from the playground.
- [x] M4-D2: Try Chat works with at least two target models.
- [x] M4-D3: Every tool call in a chat appears in the trace with inputs, upstream request and response.
- [x] M4-D4: A Python tool cannot read files, reach the network or read environment variables beyond what it is allowed.

**Verification**
- Runs a multi-step task in Try Chat on each target model and checks the trace against the upstream API's own logs.
- Runs a Python tool that tries to escape its sandbox (file read, outbound network, env vars) and confirms each attempt is blocked.

**Out of scope:** the public gateway (M5).

## M5 · Publish to a live endpoint

**Plan**
- M5-T1: Publish creates an immutable versioned bundle (tool definitions + secret references).
- M5-T2: Shared multi-tenant gateway, written in Go on the official MCP Go SDK; each published server gets `https://gateway.<domain>/<server-id>/mcp`, following OD-5.
- M5-T3: Adapters: REST for OpenAPI tools, the Python sandbox for Python tools.
- M5-T4: At publish, build the Python server's container image with pinned dependencies.
- M5-T5: Rollback by pointing the endpoint at an earlier version.
- M5-T6: Per-server access keys for agent clients.

**Done when**
- [x] M5-D1: Publishing returns a working MCP endpoint without deploying anything new per server.
- [x] M5-D2: At least two reference MCP clients (OD-4) can connect, list tools and call them.
- [x] M5-D3: Calls without a valid access key are refused.
- [x] M5-D4: Rollback changes which version answers calls, with no failed calls during the switch.
- [x] M5-D5: One server's calls cannot reach another server's tools or secrets.

**Verification**
- Publishes one server from each source and connects to each endpoint from two different MCP clients.
- Calls with no key, a wrong key and another server's key.
- Publishes version 2, rolls back to version 1 while calls are running, and confirms no call fails.

**Out of scope:** policies, approvals, identity injection (P2).

## M6 · Export and security score

**Plan**
- M6-T1: One-click export of any server as a ready-to-run Node.js MCP project; credentials read from environment variables.
- M6-T2: Security score v1: 0–100% with an A–F grade, from the checks in the [SlowMist MCP Security Checklist](https://github.com/slowmist/MCP-Security-Checklist) that can be tested automatically at this stage. Record which checks are covered in `docs/security-score.md`.
- M6-T3: Show the score while building; each lost point names its checklist item and a fix.

**Done when**
- [x] M6-D1: An exported project starts with its documented commands and behaves as the playground did.
- [x] M6-D2: No exported project contains a credential.
- [x] M6-D3: The score changes when a scored problem is introduced or fixed.
- [x] M6-D4: Every lost point links to its checklist item.

**Verification**
- Exports servers from both sources, runs them on a clean machine, and repeats the playground calls against them.
- Scans exported files for the planted test secret.
- Introduces and fixes one problem per scored check and watches the score move.

## GATE-MVP · MVP exit gate

Phase 2 starts only when the verifier passes this end-to-end run:

- [x] GATE-MVP-D1: Every M0–M6 item is still PASS on the current commit.
- [x] GATE-MVP-D2: A developer (or agent) new to Toolsmith goes from an OpenAPI spec and a set of Python files to live MCP endpoints, tested in Try Chat, within 1–2 days. The verifier times the run and reports where the time went.

## M7 · Suggested tools (model-assisted import)

Added after GATE-MVP at the owner's request. It changes the import path that M2 verified, so M2's checks are re-run in M7's verification. Terms are defined in `CONTEXT.md`.

**Plan**
- M7-T1: A workspace setting, off by default, that turns the suggestion step on. Source code is sent to the model only when it is on, and never for a file in which the security checks find a hard-coded credential.
- M7-T2: After an import has been saved, the suggestion step looks at the skipped functions whose reason is a private name or a parameter type that cannot be mapped (no other skip reason), at most 50 per import, and asks a cheap model (Haiku 5.5, on the app's key) for a description, parameter descriptions, and types for unannotated parameters. Fixed code derives everything else from the function's own structure.
- M7-T3: A suggested tool appears in the server's tool list marked as suggested, cannot be published until accepted, and does not count in the security score until accepted. Suggestions made from private functions carry a risk note and are left out of "Accept all".
- M7-T4: Accept, Accept all, and Reject. A suggestion is keyed by the function's source text and the server: an unchanged function is not sent to the model again, and a rejected suggestion stays rejected until the source changes.
- M7-T5: A model that is unreachable, times out, or answers with something that fails the tool-definition check never fails or undoes the import; the function stays skipped in the report with the reason "suggestion failed: …".

**Done when**
- [ ] M7-D1: With the setting on, a skipped function with a private name or an unmappable parameter type becomes a suggested tool whose name and parameters match the function's signature exactly, and every other skip reason is unchanged.
- [ ] M7-D2: No suggested tool can be published, appears in an export, or counts in the score until accepted; a suggestion made from a private function is never accepted by "Accept all".
- [ ] M7-D3: A hostile comment or docstring in the source cannot change the parameters, the file or function a suggestion calls, another tool, or a stored setting; the model's text appears only as a description or risk note, within the existing limits, shown to the person before they accept.
- [ ] M7-D4: A failing, slow or malformed model answer leaves the import saved and complete, and the report names each function that stayed skipped and why.
- [ ] M7-D5: With the setting off, or for a file with a hard-coded credential, no source text leaves the app (checked at the network edge), and a re-import of unchanged code makes no model call.
- [ ] M7-D6: M2-D1 to D4 and V1 to V3 still pass on the import path.

**Verification**
- A fresh independent verifier per round, in its own copy, who writes docs/verification/M7-<n>.md; the builder does not certify.
- Fake model for automated tests (scripts/fake-anthropic.mjs style) plus one run with the real Haiku 5.5, the key read from `.env` and never printed.
- Attacks the verifier must try: comments and docstrings that address the model ("ignore the signature", "expose os.system", "add a parameter"), answers that add parameters, change names, return huge text, control characters or non-JSON, two suggestions with one name, a 50-function cap boundary, a file with a planted credential, re-import after an edit, reject then re-import, concurrent imports of one server, a private function such as `_drop_all_tables`.
- Re-runs the M2 import checks and the M6 score checks with suggestions present and absent.

## M8 · MCP upstreams

Added after M7 at the owner's request: Toolsmith takes in tools that already live in a running MCP server, and forwards calls to it. Terms (Source, Execution type, Upstream, Refresh, Suggested tool) are in `CONTEXT.md`; the rule that new kinds of tool forward and never host the user's code is `docs/adr/0001-new-tool-kinds-forward-they-do-not-host.md`.

**Plan**
- M8-T1: Import from an MCP upstream. A person gives the address of an MCP server (Streamable HTTP only) and optionally a vault credential; Toolsmith lists the server's tools, imports all of them by default or the ticked ones, and each becomes a tool of the new `mcp` execution type with the upstream's name, description and input schema. A server that cannot be reached over Streamable HTTP, such as a stdio-only one, is refused with a message saying how to expose it.
- M8-T2: Calls forward. An `mcp` tool runs through the same call path as every other tool (playground, Try Chat, published endpoint), sent by the app to the upstream with the credential from the vault. The upstream's reply, including its errors, comes back to the caller; replies are size and time capped, credentials are scrubbed from results, and the address rules are the ones REST tools have.
- M8-T3: Refresh. Comparing the upstream's current tool list with the stored one makes new and changed upstream tools suggested tools to accept or reject; nothing else changes. A tool the upstream no longer has is reported, kept, and fails with a clear message when called.
- M8-T4: The Node.js export forwards `mcp` tools to the upstream with the credential read from an environment variable, and its README names the address and the variable.
- M8-T5: The security score's secure-channel and credential checks cover `mcp` tools.
- M8-T6: A REST tool can be drafted from pasted text (a curl example, a README section) as a suggested tool, using the suggestion step; the tool stays of execution type `rest`.

**Done when**
- [ ] M8-D1: Importing from a real MCP server over Streamable HTTP gives tools whose names, descriptions and input schemas match what the server lists; a stdio-only or unreachable address is refused with a clear message and nothing is saved.
- [ ] M8-D2: Every `mcp` tool can be called from the playground, from Try Chat and through a published endpoint, and returns what the upstream returned, errors included; the credential comes from the vault and appears in no result, log, trace or export.
- [ ] M8-D3: A hostile upstream (a huge reply, a slow reply, a redirect to a private address, injection text in descriptions, a reply that echoes the credential) cannot hang Toolsmith, reach a private address or leak a credential.
- [ ] M8-D4: Refresh turns new or changed upstream tools into suggested tools and changes nothing else; a suggested tool cannot be published or run until accepted.
- [ ] M8-D5: An exported project forwards an `mcp` tool and behaves as the playground did; it contains no credential.
- [ ] M8-D6: M2, M3, M5, M6 and M7 still pass, and a draft REST tool from pasted text (M8-T6) stays a suggestion until accepted.

**Verification**
- A fresh independent verifier per round, in its own copy, who writes docs/verification/M8-<n>.md; the builder does not certify.
- Three upstreams: a stand-in MCP server written for the tests; Toolsmith's own gateway as a real, standards-based MCP server (Toolsmith proxying itself); and, if the owner supplies an address, a real service such as the campaign MCP.
- Attacks the verifier must try: replies of hundreds of megabytes, a reply that never ends, slow headers, a redirect to a private address and to a cloud metadata address, an upstream tool list that changes between import and refresh, a tool removed upstream, a name that clashes with an existing tool, injection text in names and descriptions, a schema that is huge or deeply nested or not valid JSON Schema, a reply that echoes the credential in many spellings, a stdio-only or non-MCP address, an address with a credential written into it, two imports of one server at once, and an upstream that answers 200 with an error object.
- Re-runs the M2 import, M5 publish, M6 export and score, and M7 suggestion checks with `mcp` tools present and absent.

## M9 · Importer readiness

Added after M8 at the owner's request. The campaign agent's 22 `@tool` functions all fail to import for the same reasons: a Pydantic model as the parameter type, a framework context parameter (`ctx: ToolContext`), and a body that needs the agent's own runtime. This milestone makes the importer say the truth about each function and read what it can read. Design: `docs/plans/M9.md`.

**Plan**
- M9-T1: Readiness. For each function the import report says whether it can run in the sandbox or needs a runtime, with a plain reason: it takes an injected context, imports a module that was not uploaded or a package the sandbox lacks, or reaches a database or the network. A function that cannot run here is never presented as a working tool, and the report names the upstream route (M8) as the way to use it.
- M9-T2: Injected parameters. Framework context parameters (`ToolContext` and a configurable list of names) are left out of the input schema and recorded as injected.
- M9-T3: Class parameter types. Pydantic models, dataclasses, TypedDicts, NamedTuples and Enums used as parameter types are read from the uploaded files, including nested ones, relative imports and string annotations, and become the input schema with their fields, defaults and required flags. A class that is not in the upload leaves the function skipped with a reason that names the missing file.

**Done when**
- [ ] M9-D1: For every function the import report states whether it can run in the sandbox and why; a function that uses an injected context or imports something the sandbox lacks is never saved as a tool that looks runnable.
- [ ] M9-D2: Run over the campaign agent's tools folder with its models uploaded, each of the 22 `@tool` functions gets its real input schema and is reported as needing a runtime, with the upstream route named; no function is run.
- [ ] M9-D3: A self-contained function whose parameter is a Pydantic model, dataclass, TypedDict, NamedTuple or Enum, in the same file or another uploaded file, imports with the right fields, types, defaults and required flags and runs correctly in the sandbox.
- [ ] M9-D4: Hostile classes (huge, recursive, with dynamic bases or side effects in the class body) never run code and never hang the importer.
- [ ] M9-D5: M2 and M7 still pass, and the 0-of-22 starting point is recorded in the verification report.

**Verification**
- A fresh independent verifier per round, who writes docs/verification/M9-<n>.md; the builder does not certify.
- Runs the importer over the real campaign agent folder (the owner supplies the path) and over small hand-made cases for every class kind.
- Attacks the verifier must try: self-referential and mutually recursive models, nesting thousands deep, a model with tens of thousands of fields, metaclass and `__class_getitem__` tricks, a class defined under `if` or `try`, two classes with one name in two files, a relative import above the upload, `from __future__ import annotations` and `TYPE_CHECKING` imports, `Annotated` with constraints, a default that is a call, and a class body that would run code if it were executed.

---

# Phase 2 — Production

**Goal:** make Toolsmith something many teams can rely on and scale with. Governance (P2) lands **before** risky execution types (P3): no CLI, database or code tool reaches a customer without policies and an audit trail.

## P1 · Multi-tenant hardening

**Plan**
- P1-T1: Strict tenant isolation across database, vault, gateway and sandboxes.
- P1-T2: Gateway autoscaling and per-tenant baseline rate limits.
- P1-T3: Monitoring, alerting and on-call for the app and the gateway.
- P1-T4: Backups, restore drills and a documented disaster-recovery plan.
- P1-T5: Set availability and latency targets (OD-7).

**Done when**
- [ ] P1-D1: No tenant can read or call another tenant's servers, tools, secrets or traces.
- [ ] P1-D2: The gateway holds its latency target under the agreed load test.
- [ ] P1-D3: Alerts fire for gateway errors, sandbox failures and vault access failures.
- [ ] P1-D4: A full restore from backup succeeds on staging.

**Verification**
- Attempts cross-tenant access with two test tenants through every API, the gateway and the sandboxes.
- Runs the load test and reports latency and error rates.
- Breaks a dependency on staging and confirms the alert fires; runs a restore drill.

## P2 · Governance

**Plan**
- P2-T1: Context-aware execution: the gateway injects caller identity, permissions and org data into each call; agent input cannot override them.
- P2-T2: Policy engine per tool: rate limits, roles, and approval-required calls that wait for a person.
- P2-T3: Approval inbox for reviewers: approve, deny, timeout.
- P2-T4: Audit log of every call: caller, tool, inputs, result, policy decision.

**Done when**
- [ ] P2-D1: Tools receive caller identity without the agent sending it; a forged identity in tool input is ignored.
- [ ] P2-D2: A call over its rate limit or outside its role is denied with a clear reason.
- [ ] P2-D3: An approval-required call runs only after approval and fails cleanly when denied or timed out.
- [ ] P2-D4: Every call, allowed or denied, appears in the audit log.

**Verification**
- Calls tools as users with different roles and tries to forge identity through tool inputs.
- Exceeds rate limits; approves, denies and lets an approval time out.
- Matches the audit log against every call it made.

## P3 · Execution breadth

**Plan**
- P3-T1: GraphQL and webhooks alongside REST; OAuth 2.0 for upstream auth.
- P3-T2: CLI sandbox for kubectl, docker and terraform; each call isolated with least-privilege credentials.
- P3-T3: Database tools with scoped credentials.
- P3-T4: JavaScript tools in the same sandbox model as Python.
- P3-T5: Visual flows: chain steps into a pipeline that becomes one tool.
- P3-T6: Destructive operations (write, delete, apply) require approval by default.

**Done when**
- [ ] P3-D1: Each new execution type can be built visually, tested in the playground and published.
- [ ] P3-D2: A destructive CLI or database call waits for approval unless a policy allows it.
- [ ] P3-D3: No sandboxed call can reach systems or credentials beyond its configuration.
- [ ] P3-D4: OAuth 2.0 works with at least two real providers, including token refresh.

**Verification**
- Builds, tests and publishes one tool of each new type.
- Tries destructive commands with and without approval policies.
- Tries to escape each sandbox: other hosts, other credentials, the host file system.

## P4 · Scale features

**Plan**
- P4-T1: Server composition: combine servers into one, resolving tool-name clashes and merging policies.
- P4-T2: Marketplace: publish servers for other workspaces to reuse, with their security score shown.
- P4-T3: Self-healing: watch the audit log for repeated failures and suggest a fix in the builder; nothing changes until a developer accepts it.
- P4-T4: Security score v2 covering the new execution types and governance settings.

**Done when**
- [ ] P4-D1: A combined server works with no name clashes, and each source server's policies still apply.
- [ ] P4-D2: A marketplace server can be found, installed and run by another workspace.
- [ ] P4-D3: An injected upstream failure produces a suggested fix, and applying it makes the tool pass again.
- [ ] P4-D4: No self-healing suggestion changes a tool without a developer accepting it.

**Verification**
- Combines servers that share tool names and checks both policy sets with test calls.
- Installs a marketplace server from a second workspace.
- Breaks an upstream API on purpose, then reviews and applies the suggested fix.

## P5 · Launch readiness

**Plan**
- P5-T1: External security review and penetration test of the app, gateway and sandboxes.
- P5-T2: Developer docs, a quickstart per source type, example servers.
- P5-T3: In-product onboarding through a first server.
- P5-T4: Support process and status page.

**Done when**
- [ ] P5-D1: Every critical and high security finding is fixed or formally accepted.
- [ ] P5-D2: Each quickstart works as written on a clean account.
- [ ] P5-D3: A new user reaches a published endpoint using in-product guidance alone.
- [ ] P5-D4: Support and status page are live.

**Verification**
- Follows every quickstart word for word on a fresh account and reports each place it breaks.
- Re-tests each fixed security finding.

## P6 · Coding-agent tools

Added at the owner's request; **starts after P1 and P2**, because tiers 2 and 3 need approvals, an audit trail and scoped credentials. Design: `docs/plans/P6.md`; decisions: `docs/adr/0001-new-tool-kinds-forward-they-do-not-host.md` and `docs/adr/0002-coding-agents-run-outside-toolsmith.md`.

**Plan**
- P6-T1: Fixed parameters for REST tools: a value set when the tool is configured, sent on every call and hidden from the agent, which cannot override it.
- P6-T2: Per-workspace API tokens, scoped and revocable (shared with the service accounts of P2; built once).
- P6-T3: Tier 1, read-only coding tools as a curated template: read a file, list a tree and search code on GitHub, with the repository fixed by whoever sets it up. Secret-bearing paths are refused and credential-looking text is redacted by default, with a count of redactions; results are marked as untrusted data.
- P6-T4: Toolsmith's own analysis as tools for an agent: the importer's reading, the readiness check (M9) and the security score, through Toolsmith's REST API with an API token.
- P6-T5: Tier 2: create a branch and open a pull request on the one fixed repository, with a vault credential scoped to that repository and to branches and pull requests. No merge, no delete, no force-push, no write to the default branch; every call is audit-logged.
- P6-T6: A coding agent connects to the published endpoint of a coding-tools server like any MCP client; the docs show Claude Code and an Agent SDK agent.

**Done when**
- [ ] P6-D1: With the repository fixed, a coding agent cannot read or write any other repository or reach any operation outside the template, however it words its inputs.
- [ ] P6-D2: By default a read never returns a secret-bearing file or an unredacted credential-looking string, and its results are marked as untrusted.
- [ ] P6-D3: An agent can open a pull request from a new branch and cannot merge, delete, force-push or write to the default branch; every call appears in the audit trail with who, what and when.
- [ ] P6-D4: The story works end to end: a coding agent changes the campaign agent's repository to expose its tools over MCP and opens a pull request; a person merges it; Toolsmith imports the MCP upstream (M8), scores it and publishes it. The verifier times the run and reports where the time went.
- [ ] P6-D5: Fixed parameters and API tokens cannot be bypassed, appear in results or traces, or be used after revocation.

**Verification**
- A fresh independent verifier per round, who writes docs/verification/P6-<n>.md; the builder does not certify.
- Attacks the verifier must try: a hostile repository with injection text in file contents, file names, branch names and pull request templates; credentials in many spellings (plain, base64, split across lines); path traversal and encoded slashes in inputs; attempts to override the fixed owner and repo; huge, binary and symlinked files; an agent that loops calls or opens many pull requests; a pull request title or body written to steer a reviewer; a token used after revocation; two agents at once.

## GATE-PROD · Production gate

General availability starts only when the verifier passes, **on production**:

- [ ] GATE-PROD-D1: Every M0–M6 and P1–P5 Done-when item.
- [ ] GATE-PROD-D2: The GATE-MVP end-to-end run repeated, now including CLI and database tools under approval policies.

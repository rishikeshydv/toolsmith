# Decisions

One line of reasoning per decision. Open decisions are tracked in MILESTONES.md.

## Decided

- **Gateway: Go** — network-heavy multi-tenant proxy; Tier 1 official MCP SDK (`github.com/modelcontextprotocol/go-sdk`).
- **Sandboxed execution runs in separate isolated workers, never in the gateway process** — an escape from a tool must not reach other tenants' routing or secrets.
- **One shared multi-tenant gateway, no per-server deployment** — publishing is a data change, so rollback is repointing an endpoint.

## OD-1 (decided in M0)

- **App: TypeScript, Next.js + tRPC** — one codebase for UI and API, and tool-definition types are shared with the UI and the Node.js export.
- **Python import parsing: small Python service using the stdlib `ast` module** — reads functions, type hints and docstrings without executing user code.
- **Database: PostgreSQL** — relational fit for workspace → server → tool with append-only versions; JSONB for schemas; row-level security available for P1 tenant isolation.
- **Cloud: AWS, containers on ECS** — mature primitives for gateway autoscaling (P1) and a clean staging/prod split.
- **Deploy target:** app, gateway and importer on ECS Fargate; sandbox workers on EC2-backed capacity (see OD-2).

## OD-2 (decided in M0)

- **Sandbox: gVisor (`runsc`) containers** — syscall-level isolation with standard container images, which fits the per-server pinned-dependency image built at publish (M5-T4).
- **Consequence:** Fargate does not allow custom container runtimes, so gVisor workers run on EC2-backed ECS (or EKS) nodes. Revisit Firecracker for CLI tools in P3.

## M1 (decided by the builder, routine choices)

- **Auth: Better Auth, email + password, organization plugin** — sign-up, sessions and password hashing are handled by a maintained library; an organization is a workspace, so team membership comes with it.
- **ORM: Drizzle, with generated SQL migrations in `app/drizzle/`** — one schema runs on both PGlite and Postgres; migrations apply on start.
- **Database in dev and tests: PGlite (in-process Postgres); `DATABASE_URL` switches to real Postgres** — a fresh clone needs no Docker; verified only against PGlite so far (see handoff).
- **Tool versions are append-only rows in `tool_versions`; `tools.current_version` points at the latest** — an old version can never be changed, and a save locks the tool row so two simultaneous saves get different version numbers.
- **Tool names are unique per server, enforced by the database** — a published server cannot expose two tools with the same name.
- **`authRef` must look like `secret:<name>`** — a pasted raw key is rejected, so credentials cannot enter a tool definition by accident (the vault itself is M3).
- **REST (`/api/v1`) and tRPC both call one service layer** — REST is curl-able for verifiers and agents; tRPC gives the UI typed calls; neither holds its own rules.
- **Unknown or non-member workspace/server/tool ids return 404, not 403** — outsiders cannot learn which ids exist.
- **pnpm pinned with `packageManager`** — CI and fresh clones use the same pnpm as the builder.

## Process exceptions

- **M2 started before M1 was Verified (2026-12-08, owner decision).** M1-D4 (CI runs on every change and deploys to staging) is deferred until AWS staging exists and a first CI run has happened. This is an owner-approved exception to the plan's "one milestone at a time, in order" rule. M1 stays `In progress`; M1-D1 to D3 can still be verified independently, and D4 must be met before GATE-MVP.

## OD-6 and M2 choices

- **OD-6: Python tools come from existing scripts only** — import uploaded `.py` files or a repo; no in-browser code editor. Smallest MVP and matches M2-T2; editing inside Toolsmith can be added later.
- **Repo import: public `https://github.com/...` repos only** — shallow clone with size and time limits, `.py` files are read with `ast` and never executed. Other hosts and private repos are out of M2; arbitrary URLs would be an SSRF and abuse risk.
- **Importer service: FastAPI over HTTP, called by the app via `IMPORTER_URL`** — closes the "how does the app call the importer" gap noted in the M0 verification. The parsing logic itself is plain functions with no web code, so it is testable without a server.
- **An OpenAPI operation (path + method) becomes one tool** — M2-D1 says "every path"; a path with GET and POST holds two operations, so one tool per operation is the only reading that keeps both callable. Assumption stated here so the verifier can challenge it.
- **Tool definition gains an optional `source` object** (kind, and for OpenAPI the method, path and server URL; for Python the file and function) — without it an imported tool would forget how to reach its upstream or where its code is. Credentials are still never stored.
- **Imports are all-or-nothing** — everything is parsed and validated first, then saved in one database transaction; any invalid file or spec saves nothing.
- **Name clash with an existing tool on the server: the incoming tool is skipped and listed in the report** — an import never overwrites a tool someone may have edited.

## M2 changes after the first independent verification (attempt 1: FAIL)

The verifier (`docs/verification/M2-1.md`) failed M2-D2, D3 and D4. What changed, and why:

- **A `$ref` that points at nothing, or is not a valid pointer, now fails the whole import with a 400 naming the operation.** It used to be listed as "skipped" while the other operations were saved, which is a half-import. Only references that are valid but unsupported (to another file or URL) are still skipped with a reason.
- **Python `bytes` is accepted as base64 text** (`{"type": "string", "contentEncoding": "base64"}`). Parameters whose type has no JSON form (`Callable`, user-defined classes) are still skipped and named in the report. **This narrows "typed" to "typed with a type that can be sent as JSON"**; the owner should confirm that reading. The `Callable` example was removed from the fixture set and is covered by an inline test instead.
- **Nothing is dropped silently any more:** functions in `match` and `try/except*` blocks, methods of nested classes, functions inside other functions, and OpenAPI 3.2 `query` and custom methods are all listed with a reason.
- **A NUL character (U+0000) anywhere in a spec, docstring or default is a 400 with its location** (it used to be a 500, because the database cannot store it). The same check is in the shared tool rules, so it covers hand-built tools too.
- **A YAML alias bomb is a 400**, and an infinite float default like `1e999` no longer crashes the importer.
- **A property named `nullable` is no longer deleted** (the 3.0 `nullable` keyword was being removed from property maps and literal data such as `default` and `enum`).
- **Schemas are checked as JSON Schema 2020-12, and regular expressions in `pattern` must compile** — so fixed-length tuples (`prefixItems`) mean what they say, and a tool with an invalid pattern is refused.
- **A request body must be JSON and say so (`Content-Type: application/json`), otherwise 415.** An empty body is allowed for calls that need none.
- **Python imports are capped at 10 MB of source in total** (before, only each file was capped).
- Known and left alone: header parameters and same-name path/query parameters are dropped with a warning rather than blocking the tool; a race on tool names under real Postgres is untested.

## M2 changes after the second independent verification (attempt 2: FAIL)

The second verifier (`docs/verification/M2-2.md`) found a longer tail of edge cases. Rather than patch them one at a time, the causes were fixed as classes, and randomised tests were added that damage thousands of specs and Python files and require "a clear 400, or a report that adds up, never a crash":

- **Characters a database cannot store (NUL, unpaired surrogate halves) are refused up front with their location**, in OpenAPI text (JSON escapes such as `\ud800`) and in Python source (docstrings, defaults, `Literal` values). Python `Literal` values and defaults that JSON cannot carry exactly (infinity, integers beyond 2^53, lone surrogates) are skipped or left out, with a reason, instead of crashing.
- **The key `__proto__` is refused** (JavaScript treats it specially), and a parameter or path variable named `__proto__` is refused. **`$ref` lookups use own properties only**, so `#/components/schemas/constructor` or `#/__proto__` point at nothing instead of at JavaScript built-ins.
- **A document that refers to itself through YAML aliases is a 400**, not infinite recursion (found by the randomised test).
- **Numbers JSON cannot hold (`1e400`, `.inf`) are a 400 naming the place.** Integers beyond 2^53 are kept approximately and the report says so (real specs use `int64` maxima, so refusing them would reject legitimate input).
- **Nothing is dropped silently any more:** unknown or wrongly-cased path-item keys (`GET`, `gett`), operation callbacks, names in `__all__` that are not plain functions, and Python files and folders left out of a repo import (ignored folders, symbolic links) are all listed.
- **A spec that is wrong inside fails as a whole:** `parameters` that is not a list, a `requestBody` with no `content`.
- **A `{variable}` in a path with no parameter definition is added as a required string input, with a warning** — so the tool can still be called.
- **A required header parameter's warning now says it is required and that the API may refuse calls without it** (headers are still not sent; see Known gaps).
- **A byte-order mark at the start of a Python file is accepted, as Python itself does.** Empty tuple types and absurdly nested type hints no longer crash the importer.
- Known gaps, not fixed: header and cookie parameters are not inputs (only path and query are); real Postgres and Python 3.11 are untested.

## M2 details (decided while building)

- **A Python function is "typed" when every parameter has a type hint; the return hint is not required** — the input schema needs only the parameters, so requiring a return hint would skip useful tools for no gain.
- **Only top-level `def`/`async def` become tools; methods and functions inside `if`/`try`/`with`/loops are skipped and listed** — their real signature or availability cannot be known without running the file.
- **Public means no leading underscore, unless the file has a literal `__all__`, in which case `__all__` decides** — follows how Python itself defines a module's public names.
- **`bytes`, user-defined classes, dataclasses and callables are unsupported types, so those functions are skipped with the type named** — there is no honest JSON form for them yet.
- **A function with no docstring still becomes a tool with the description "Calls <name>." plus a warning** — M3-T4 is where weak tools get flagged while editing.
- **A repeated tool name across files: the first one wins and later ones are skipped with a reason** — renaming silently would hide which file a tool came from.
- **Repo import is all-or-nothing like uploads: one file with a syntax error fails the whole import, listing every bad file** — use the optional `path` folder to avoid files you do not want read.
- **Repo downloads come only from `codeload.github.com`, with redirects refused, a 25 MB download cap, a 200 MB unpacked cap, 200 files, 1 MB per file; archive contents are read in memory and never written to disk or executed** — keeps the importer from being turned into a request-forwarding or disk-filling service.
- **The app never trusts the importer's reply: every definition is re-validated with the app's own tool rules, and each tool must point at a file the importer returned** — a faulty or compromised importer cannot store tools the rules would reject.
- **The same file path with different content is refused (409); identical content is accepted** — changing code underneath existing tools would be a silent edit.
- **Membership is checked before parsing or contacting the importer on every import endpoint** — strangers cannot spend parsing or GitHub-fetch effort.

## M4 Try Chat and the call path (decided while building)

- **The playground, Try Chat and (later) the gateway share one call path** (`runToolRecord`) — a tool behaves the same wherever it is called, and the trace comes from the same data.
- **The model loop is written by hand with the official SDK (`client.messages.create`), not a framework** — the trace needs to wrap every call, and the loop is short. Tools are sent with their stored `input_schema`; no forced tool choice (the 5.x models reject it); the model's content blocks (including thinking) are stored and sent back unchanged.
- **A chat stays on the model it started with** — a model's thinking blocks are only valid for the model that produced them, so switching mid-chat would break the stored conversation.
- **The tool loop stops after 8 model calls and a server's first 128 tools are offered (by name)** — bounds cost and request size; the stop is reported (`step_limit`), never silent.
- **Tool results are passed to the model as plain text, cut at 20,000 characters, with errors marked `is_error`, and the system prompt tells the model results are data, not instructions** — results come from outside systems and can try to steer the model.
- **A refusal, a length cut-off and a model API failure are each reported plainly**, and the stored conversation never ends in a tool call without an answer, so the chat can carry on after any of them.
- **No server-side fallback model is configured** — Haiku 5.5 has none, and the fallback parameters could not be tested without a real key. Revisit when a key is available.
- **Real-model behaviour is unverified**: the tests and walkthrough use a stand-in that follows a script. They prove the loop, tracing, request validity and credential hygiene, not how Sonnet or Haiku decide to use tools.

## M4 sandbox (decided while building)

- **The Python sandbox is a fresh confined process per call, confined by the operating system** — macOS `sandbox-exec` (deny-by-default profile) for development, Linux `bubblewrap` (all namespaces unshared) inside gVisor for production (OD-2). **A machine that cannot confine code refuses to run tool code; there is no "unsafe" mode.**
- **The Linux backend is written to the same contract but has not been run on a Linux host.** Docker is not installed on the development machine and gVisor runs only on Linux, so the production path is unverified until it runs on the EC2 sandbox hosts.
- **Known residual on macOS: a tool can list `/` (the names of the top-level folders) but read nothing inside them** — Python will not start if that is denied.
- **The runner treats the tool's scratch folder as hostile: the result file is opened without following links and must be a plain file** — otherwise a tool could make it a link to any file on the machine and have the runner, which is outside the sandbox, read it back.
- **Tool code gets an empty environment, only the standard library, no network and a private temporary folder deleted afterwards** — third-party packages arrive with pinned per-server dependencies in M5.
- **Wall-clock timeout (default 10 s, max 30 s), CPU, output (64 KB), file-size (10 MB) and result (1 MB) limits** — a tool cannot hold the worker or exhaust its memory by printing.
- **Arguments reach Python as JSON values**, so a parameter typed as a date arrives as text; the tool parses it. Coercion by type hint is not done.

## M3 changes after the first independent verification (attempt 1: FAIL)

The verifier (`docs/verification/M3-1.md`) found that a credential could come back in a call result in forms the scrubber missed, and that some saved tools crashed when called. What changed:

- **The scrub list now covers every form a server might echo:** as sent; URL-encoded by both `encodeURIComponent` and `URLSearchParams` (they differ on `!~'()*`) with upper- and lower-case percent escapes; JSON-escaped; HTML-escaped (named and numeric); base64, unpadded base64 and base64url.
- **API keys and bearer tokens may only contain `A-Z a-z 0-9 . _ ~ + / = : @ ! $ * ( ) -`.** This is the alphabet real keys use. It removes the characters (quotes, backslashes, angle brackets, ampersands, percent, `#`, `?`, `;`, spaces) that different encoders rewrite differently, so a transformed echo cannot hide a credential. Basic-auth passwords stay unrestricted because the upstream only ever receives them base64-encoded. **Trade-off: a service whose keys contain other symbols cannot be used until this is relaxed.**
- **Responses are scrubbed before they are cut to the 1 MB limit, and any fragment of a credential left at the cut is removed**, so a key straddling the limit cannot leak a prefix.
- **A saved tool's input schema is checked the way calls will use it:** only JSON Schema 2020-12 may be declared, and a `$ref` must be inside the schema and point at something that exists. Calls use the same dialect, and compiled schemas are released after each call (they were cached forever).
- **A path value of `.` or `..` is refused** (encoding cannot make it safe: URL parsers read `%2E%2E` as "go up").
- **TRACE and a GET/HEAD with a body are refused with a 400; a body media type must look like one** (no line breaks, no spaces), since it becomes a header.
- **More IPv6 forms of internal addresses are blocked** (IPv4-compatible, NAT64, 6to4, Teredo, discard).
- **Size caps:** a tool definition may be at most 512 KB, call arguments 1 MB, and any request body 10 MB (413).
- **A damaged stored secret, or a wrong `VAULT_MASTER_KEY`, is a clear error (`secret_unreadable`)**, never the value.
- Known and left alone: scrubbing cannot recognise a credential an upstream transforms in some other way (for example base64 of a whole document); "replaced with [redacted]" lets a caller who can already guess a secret confirm the guess; a secret is not tied to a host, so any member of a workspace can point their own tool at their own server and receive the credential (consistent with the single-trust workspace model until P2 roles); concurrency was only tested on PGlite.

## M3 (decided while building)

- **Vault: AES-256-GCM, key from `VAULT_MASTER_KEY`; the secret's workspace and name are bound into the encryption** — a stored value copied onto another secret fails to open. The key is required when data lives on disk or in Postgres, and a temporary one is made only for the throwaway in-memory dev database.
- **No endpoint returns a secret's value, ever; there is no "reveal"** — a lost credential is replaced, not read back.
- **Credentials must be at least 8 characters and header-safe (printable, no spaces or line breaks)** — blocks header-injection and keeps scrubbing from mangling ordinary text.
- **Upstream responses are scrubbed of the credential (raw, URL-encoded and, for basic auth, base64 forms) and the reported URL hides an API key in the query string** — an upstream that echoes its headers cannot leak a secret through a tool call.
- **A REST executor was built in M3, earlier than the plan's M4 "direct mode"** — M3-D2 requires each auth type to work against a real API, and nothing can prove that without a call. `POST /api/v1/tools/{id}/call` is its minimal surface; M4 extends it with traces.
- **Calls to private, loopback and link-local addresses are blocked unless `ALLOW_PRIVATE_UPSTREAMS=1`, checked when the connection is made** — an attacker cannot pass a name check and then repoint the name at an internal address. Redirects are reported, not followed; responses are capped at 1 MB; the timeout is 30 s.
- **A tool can only use a secret that exists in its own workspace, and a secret in use (even by a removed tool) cannot be deleted** — no dangling references.
- **Removing a tool is a soft delete (`removed_at`), restorable, and its name becomes reusable; restoring checks the name and secret are still available** — "can be reverted" applies to removal too. Removal and restore are not new versions, because the content does not change.
- **Revert adds a new version copying the old content** — history is append-only, so a revert can itself be reverted.
- **The library is every active tool in the workspace; "dragging onto a server" copies it (a Python tool brings its file)** — copying keeps servers independent. A name clash offers a rename on the spot. Copies are only allowed inside one workspace.
- **Weak-tool tips are advice, never errors** — same shared function in the editor (live) and the API.
- **The form never asks for JSON, except an escape hatch per input for complex schemas, and editing a tool through the form is lossless** (tested on every fixture tool) — a tool the user did not touch does not change.
- **A tRPC procedure must not be called `call`** — tRPC reserves it and the whole router fails to load; it is `invoke`. Found by using the real UI, and now covered by a test that loads the router.

## OD-3, OD-4, OD-5 (decided by the owner, 2026-12-09)

- **OD-3: Try Chat supports two Claude models (Sonnet 5.5 and Haiku 5.5)** — one provider and one API key keeps M4 simple; it does not prove cross-vendor behaviour, which is a known limit of the MVP.
- **OD-4: Reference MCP clients are the official MCP SDK client (driven by a script) and MCP Inspector** — both are neutral, free and scriptable for a verifier.
- **OD-5: Pin the latest stable MCP spec revision the official Go SDK supports, served over Streamable HTTP** — the revision is looked up and recorded when M5 starts, so it is a fact, not a guess.

## Blanket approval to MVP (2026-12-09)

- The owner approved building M3 through GATE-MVP, including the plan's independent verifier runs, without per-step confirmation. Things the plan reserves for a human and that I cannot create myself (AWS staging, an Anthropic API key for Try Chat, a first CI run on the right GitHub account) stay open and are reported rather than faked.

## M2 third verification: fixes (all eight findings)

- `$ref` expansion stops at depth 300 and skips that operation with "nested too deeply" (was a stack overflow and a 500).
- Docstring `Args:` entry pattern made linear (was quadratic on long whitespace lines, causing a 60 s importer hang).
- Tool-name cleanup trims underscores with a loop instead of a backtracking pattern.
- A body property never overwrites a parameter: `body`, then `request_body`, then `request_body_2`, and so on.
- YAML merge keys (`<<`) are applied, as other YAML readers do.
- A path with no operations is reported as skipped; an empty `paths` gives a warning; `webhooks` or `additionalOperations` that are not mappings are refused.
- `__all__` follows Python: last assignment wins, `+=`, `.extend`, `.append` and annotated assignments are read; anything unreadable falls back to the underscore rule.
- Descriptions are cut at 1024 characters without splitting an emoji.
- A default that is not a plain JSON literal now produces a warning instead of vanishing.

## M3 second verification: fixes

- **Scrubbing** now also covers: JSON written with `\/` (PHP), every percent-encoding variant (each combination of the punctuation that encoders disagree on, both letter cases), the basic-auth username, and bodies in any charset the upstream declares (or a UTF-16 byte-order mark), which are decoded to text before scrubbing.
- **Basic-auth username and password** now share the key alphabet (username without `:`). This removes the JSON/HTML/non-ASCII escaping forms entirely instead of listing them one by one. Trade-off, recorded: a service whose password needs `%`, `&`, quotes, spaces or non-ASCII cannot be used yet. Secrets created under the old rules that break the new ones will fail to open (development data only).
- **Known limit, unchanged**: a list of encodings cannot catch an upstream that transforms the value on purpose (double encoding, hex, reversal, case change). Because a secret is not tied to a host, a workspace member can also point a tool at their own server and read the credential. Tying secrets to allowed hosts is a later item.
- **ReDoS**: argument validation runs patterns on RE2 (the `re2` package, native, prebuilt binary downloaded at install; its build is allowed in `app/pnpm-workspace.yaml`). RE2 has no lookahead or backreferences, so such a pattern now fails at call time with `400 invalid_schema`.
- **Deep nesting**: arguments deeper than 500 levels give `400 arguments_too_deep`; a tool definition deeper than 1500 levels is refused at save (iterative depth check, `shared/depth.ts`).
- Not changed (reported as minor): schemas that save but cannot be called, `$anchor` refs refused at save, no "not callable" tip for non-http base URLs, TRACE offered in the UI.

## M4 first verification: fixes and what could not be fixed

- **F1 (a tool could read other processes' environments, including `VAULT_MASTER_KEY`): not fixable on macOS.** I tried every Seatbelt rule that could apply (`sysctl-read` by name and prefix, every `process-info-*` operation, with and without `(target others)`); none stops `sysctl KERN_PROCARGS2` for a process run by the same user. Wider denies either had no effect or stopped Python from starting. So the macOS backend is now **development only and refuses to run unless `SANDBOX_ALLOW_DEV_MACOS=1`**, with the reason in the error, the README and the module docs. The real fix is a separate unprivileged user for tool code, or Linux (bubblewrap with its own pid namespace, inside gVisor), which is untested because no Linux host or Docker is available here. **M4-D4 therefore cannot be called met until it is run on Linux.**
- **F3** (write to any `.CFUserTextEncoding`) and **F7** (system log socket) fixed. Finding: in Seatbelt a bare `(deny file-write*)` does not override Apple's more specific `file-write-data` allowances; each specific operation has to be denied (`_WRITE_OPERATIONS` in `isolation.py`), outside the scratch folder.
- **F2** one message at a time per chat (`409 chat_busy`), so a call that ran is never missing from the trace. In-process lock; a multi-instance deployment needs a database lock (noted for M5/deploy).
- **F10** `runId` must be a UUID (400 otherwise). **F11** the reply reports tools left out by the 128 cap. **F8** scripts start when run through a symlinked path.
- **Not fixed, recorded:** F4 (path metadata readable: removing it stops Python starting on macOS), F5 (no memory limit on macOS; Linux relies on cgroup/gVisor limits), F6 (known M3 limit), F9 (misleading messages for oversized or deeply nested results), F12 (host and process information readable).

## M2 fourth verification: fixes

- **App freeze**: the YAML library's duplicate-key check was quadratic, so it is switched off and replaced by a linear check that keeps the same error and place. The `$ref` expansion also has a total budget across a whole import (10 million schema nodes), so many operations sharing a big schema cannot add up to minutes; going over it refuses the spec with a clear 400. A 5 MB spec with 80,000 schemas went from 50 s to 1.3 s.
- **Python 502s**: description text is trimmed with the same character set as JavaScript (U+FEFF was the gap); type-hint depth is capped (60 levels, counting through quoted forward references) and the unstorable-character search no longer recurses; repo files whose names are not valid text are left out with a note.
- **Schema meaning**: `nullable` next to `allOf`/`oneOf`/`enum`/no type becomes `anyOf` with `null` (type arrays get `null` added); a `required` or `properties` next to a `$ref` is joined with the target's; `default`, `example`, `enum`, `const` literals are never treated as schemas, so a `$ref` key inside them stays as written; a `$ref` to a named anchor skips the operation with a reason instead of refusing the spec.
- Kept as it was: an importer reply with any definition the app cannot accept is still treated as an importer fault (502), since the importer is not trusted. Left open (minor): `__all__` inside `try:` is ignored without a warning, negative `Literal` numbers are skipped, a numeric `operationId` is ignored.

## M3 third verification: fixes

- **Scrubbing by pattern, not only by list.** Each credential also becomes a pattern in which every character may be itself, backslash-escaped, percent-encoded, `\uXXXX`, `\xXX`, a numeric HTML entity (any number of leading zeros) or a named entity, in any letter case. This covers every library default the verifiers found (Gson, System.Text.Json, Go PathEscape and html/template, Rust and ESAPI encoders, PHP) and any mix of escaped and plain characters. Credentials use a small alphabet, so the alternatives for a character never overlap and matching stays linear. Case is ignored, so a case-changed echo is also removed (it may redact an ordinary lookalike, which is the safe side).
- **Still not covered, recorded:** bodies in UTF-32, UTF-16 without a byte-order mark or label, mislabelled charsets, and deliberate transformations (double encoding, hex of the whole value, reversal, ROT13, inserted zero-width characters).
- **uniqueItems freeze:** Ajv compares items pairwise; arguments with any array over 5,000 items are refused (`400 arguments_array_too_long`). Depth limit for arguments (500) now also lives in the validator itself.
- **Deep definitions:** the inputSchema depth check (1500) runs first, before any recursive check. The reference check also ignores literal data (`default`, `example`, `enum`, `const`) so a `$ref` key inside a literal no longer refuses a valid schema.
- **Process lesson:** a native addon (`re2`) passed 224 unit tests but broke the real app. `scripts/test_M3_walkthrough.sh` (real app over HTTP) must be run before handing a milestone over; it passes on this commit.

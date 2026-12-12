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

- **App freeze**: the YAML library's duplicate-key check was quadratic, so it is switched off and replaced by a linear check that keeps the same error and place. The `$ref` expansion also has a total budget across a whole import (5 million schema nodes), so many operations sharing a big schema cannot add up to minutes; going over it refuses the spec with a clear 400. A 5 MB spec with 80,000 schemas went from 50 s to 1.3 s.
- **Python 502s**: description text is trimmed with the same character set as JavaScript (U+FEFF was the gap); type-hint depth is capped (60 levels, counting through quoted forward references) and the unstorable-character search no longer recurses; repo files whose names are not valid text are left out with a note.
- **Schema meaning**: `nullable` next to `allOf`/`oneOf`/`enum`/no type becomes `anyOf` with `null` (type arrays get `null` added); a `required` or `properties` next to a `$ref` is joined with the target's; `default`, `example`, `enum`, `const` literals are never treated as schemas, so a `$ref` key inside them stays as written; a `$ref` to a named anchor skips the operation with a reason instead of refusing the spec.
- Kept as it was: an importer reply with any definition the app cannot accept is still treated as an importer fault (502), since the importer is not trusted. Left open (minor): `__all__` inside `try:` is ignored without a warning, negative `Literal` numbers are skipped, a numeric `operationId` is ignored.

## M3 third verification: fixes

- **Scrubbing by pattern, not only by list.** Each credential also becomes a pattern in which every character may be itself, backslash-escaped, percent-encoded, `\uXXXX`, `\xXX`, a numeric HTML entity (any number of leading zeros) or a named entity, in any letter case. This covers every library default the verifiers found (Gson, System.Text.Json, Go PathEscape and html/template, Rust and ESAPI encoders, PHP) and any mix of escaped and plain characters. Credentials use a small alphabet, so the alternatives for a character never overlap and matching stays linear. Case is ignored, so a case-changed echo is also removed (it may redact an ordinary lookalike, which is the safe side).
- **Still not covered, recorded:** bodies in UTF-32, UTF-16 without a byte-order mark or label, mislabelled charsets, and deliberate transformations (double encoding, hex of the whole value, reversal, ROT13, inserted zero-width characters).
- **uniqueItems freeze:** Ajv compares items pairwise; arguments with any array over 5,000 items are refused (`400 arguments_array_too_long`). Depth limit for arguments (500) now also lives in the validator itself.
- **Deep definitions:** the inputSchema depth check (1500) runs first, before any recursive check. The reference check also ignores literal data (`default`, `example`, `enum`, `const`) so a `$ref` key inside a literal no longer refuses a valid schema.
- **Process lesson:** a native addon (`re2`) passed 224 unit tests but broke the real app. `scripts/test_M3_walkthrough.sh` (real app over HTTP) must be run before handing a milestone over; it passes on this commit.

## M3 fourth verification: fixes

- **Scrubbing rebuilt as decode, then search** (`server/scrub.ts`). The response text is decoded once into a plain character stream (percent escapes, `\uXXXX`, `\xXX`, a backslash before any character, numeric and named HTML entities, any letter case; each escape limited to 8 digits) that remembers which part of the original each character came from. The credential's raw and base64 forms are found in that stream with a linear (Knuth-Morris-Pratt) search and the original spans are replaced. This replaces both the list of encoded forms and the per-character regular expressions: it covers every mix of escaped and plain characters, the basic-auth `Authorization` header in any escaped form, and it stays linear whatever the credential looks like (a 4096-character repetitive credential against 1 MB of near-matches took 25 s with the regular expression). Response header names are scrubbed too. The size-cut escape trick no longer works because escapes longer than 8 digits are not decoded.
- **Argument checks run in a worker thread** (`execution/validation-worker.ts`) with a 2-second limit. A schema can be small and still be slow (a `$ref` fan-out is exponential; many patterns times many keys multiplies), and per-keyword caps cannot cover every combination, so the whole check is stopped by terminating the worker; the call is refused (`400 validation_timeout`), the app keeps answering, and a new worker starts for the next call. Checks run one at a time (64 waiting at most). The worker is plain JavaScript in a string and loads `ajv` and `re2` from node_modules, so both are listed in `serverExternalPackages`. The earlier caps (500 levels deep, 5,000 items per array) stay as cheap first checks.
- Path field: leading slashes are collapsed on save (`//auth/x` becomes `/auth/x`).
- Known limit, unchanged: the same worker design would also suit the OpenAPI importer (M2 uses a cooperative deadline instead).

## M2 fifth verification: fixes

- **A time limit for the whole class of "one upload freezes the app".** Spec processing runs on the app's only thread, so every loop that touches user data now calls a cooperative deadline check (5 s per spec); going over gives `400 the spec took too long to process`. This bounds any quadratic spot not yet found. It is a limit on blocking, not a promise of speed, so a worker thread remains the stronger design for later.
- Specific freezes fixed: renaming repeated operation names no longer restarts counting at `_2` each time (a counter per name); each distinct `$ref` text is looked up once and named by a small number, and path labels are cut short, so very long reference names cost nothing extra.
- **Size, not only node count:** expanding `$ref`s now also charges the text produced (2 million characters per operation, 64 million per import). A small spec that fans out to gigabytes skips the operation (or refuses the import) instead of a 500 or a tool list that can never be read again.
- **OpenAPI 3.1 siblings of a `$ref`:** keywords other than annotations (`description`, `title`, `example`, `default`, ...) are now joined with the target as `allOf: [target, siblings]`, so both apply. 3.0 keeps the older merge (siblings win, `required` joined), because 3.0 formally ignores siblings.
- **YAML:** any parser warning (unresolved or unsupported tags such as `!!omap`, `!!set`, `!!binary`) refuses the spec, dates, sets, maps and binary values are refused, and duplicate keys are compared by their string form (so `1` and `'1'` clash).
- **Request bodies** are read as a stream and refused over 10 MB (413) even without a Content-Length header.
- Not done: parameter `style`/`explode` are not kept in `source` (matters when queries with arrays are sent in M4), and `__all__` built in unreadable ways still falls back without a warning.

## M3 fifth verification: fixes

- **Escaping more than once.** The decoder now undoes up to three layers, composing the map back to the original text, and searches every layer (so a login redirect that carries the original URL, or JSON inside a JSON string, is scrubbed). It also reads `&amp;`, `&num;`, `&percnt;` and `&bsol;`.
- **The size cut is made on the original text** (`scrubAndCut`): the cut point is moved back to the start of any credential it would split, in whatever escape, and text known to be incomplete (the read stopped at its limit) is always cut at the limit. This replaces the old trailing-fragment trim, and corrects the earlier claim that the padded-escape trick was closed: it was not; this is what closes it (the escape no longer needs to be recognised, because everything after the limit is dropped).
- **Argument checks:** the checker returns at most 20 short errors (the rest are counted), so a schema that fails a million times cannot flood the main thread with its answer; a pool of three workers serves waiting checks round-robin across callers; one caller may have 4 checks waiting or running (more get `502 busy` for that caller only); and a failed compile resets the worker's Ajv instance, so an `$id` registered by a broken schema cannot break another user's valid schema.
- `make test` is no longer flaky: the M2 test of the total expansion limit accepts either clean refusal (limit reached, or the 5 s deadline) under load.
- Still open, minor: the REST API itself still stores a path like `//x` (only the form collapses the slash); the "already exists" message after Cancel; tool saves check the 512 KB size after the schema checks.

## M2 sixth verification: fixes (three of them repaired my own earlier fixes)

- **Path placeholders** were checked with a scan per placeholder (quadratic) outside the deadline: now a set, a deadline check in the loop, and a path with more than 1,000 `{variables}` skips the operation.
- **Data values are charged to the size budget.** `default`, `example`, `enum` and `const` were copied by reference without cost, so a fan-out still multiplied a 1 MB literal. They are now measured once per object and charged on every copy. Each finished tool is also limited to 512 KB, and an import to 5,000 operations (the largest real specs tried have about 1,300), which also bounds the database save.
- **`!!float 100`, `!!int`, `!!str`** are standard tags the YAML library only warns about; they now read as the plain number or string (as PyYAML does) instead of refusing the spec (Vimeo's real spec uses one). Other tag warnings still refuse it.
- **3.1 siblings:** a `summary` next to a `$ref` is an annotation; parameters and request bodies (which are not schemas) take their reference siblings as plain replacements instead of an `allOf` wrapping (which had hidden `name` and `content`); `unevaluatedProperties`/`unevaluatedItems` stay beside the `allOf`; a `true` target keeps its siblings and a `false` target stays `false`.
- **`pattern` inside data:** only schema positions are checked as regular expressions (not `default`, `example`, `enum`, `const`, `x-` extensions), so `example: {pattern: "*.txt"}` no longer refuses an operation, and the Python importer's `{"pattern": ...}` default no longer makes the app call the importer faulty.
- **YAML keys:** `null` and `''` count as the same key.
- Open: the deadline is still cooperative (a worker is the stronger design); with the in-process development database a large save can still hold the app (production uses Postgres, where it does not).

## M3 sixth verification: fixes

- **The scrubber's memory no longer depends on the body.** Matches are counted in a difference array as they are found (one number per original character), instead of recording every match in every decoding round (a million overlapping matches took 350 MB). Text read only in part always loses its last `margin` bytes, whatever charset it was decoded from, so a UTF-16 body is cut as well.
- **Small, plain schemas skip the workers.** A schema that uses only cheap keywords (`type`, `properties`, `required`, `items`, `enum` under 100 values, bounds, `anyOf`/`oneOf`/`allOf`, ...), has at most 500 nodes, and arguments of at most 5,000 nodes, is checked on the spot: its cost is bounded by size times size. Only schemas using `$ref`, `pattern`, `patternProperties`, `propertyNames`, `uniqueItems`, `contains`, `unevaluated*`, `dependent*`, `if`/`then`/`else`, or bigger than that go to the workers. So ordinary parallel calls (a model making several tool calls at once, M4) and the crowd of ordinary users never wait behind or are refused because of someone else's slow schema. A crowd of throw-away accounts can still fill the worker queue with deliberately slow schemas and make other users' *slow-schema* calls wait or get `502 busy`; ordinary calls are unaffected. Limiting sign-ups (the `X-Forwarded-For` bypass is a deployment matter, to settle with M1-D4) is the real answer to that.
- **`$id`, `$anchor`, `$dynamicAnchor`, `$dynamicRef`, `$recursiveAnchor`, `$recursiveRef` are refused in an input schema.** Their names stay registered in the checker, so one user's schema could break another's. They are not needed: references inside one schema are plain `#/$defs/name` paths.
- Not done, recorded: a credential made only of digits can turn redacted JSON into invalid JSON; four-layer escaping, `\u{2b}`, `\U0000002b` and base64 wrapped across lines are not decoded.

## M2 seventh verification: fixes (two repaired my own earlier fixes)

- **The size count crashed on a long array** (`stack.push(...array)` overflows the call stack past about 120,000 items); it now loops, and counts numbers as 4 characters.
- **The per-tool limit is 1 MB, not 512 KB**: Kubernetes core's Pod body is 559 KB expanded, mostly descriptions, and real specs must not lose operations to a limit chosen against small ones. The per-operation text budget (2 million characters) and the per-import budget (64 million) still bound the work.
- **Anything copied into every tool is now bounded**: the server URL is worked out once per server object, limited to 2,048 characters (variables defaults too); a longer one leaves the tool without a base URL instead of copying it 5,000 times.
- **Messages are cut**: any reference or text put into a skip reason or warning is shortened (120 characters in messages, 300 in the final report), so repeating one long `$ref` in every operation cannot make a response too big to send after the import has already been saved.
- **The deadline reads the clock every 16 checks** instead of every 256 (the 4.9 MB server-URL case made one check per operation and never fired).
- **`nullable` applies only in OpenAPI 3.0** (later versions ignore it; the old code turned it into a null type in 3.1 too). A sibling `unevaluated*` next to a `$ref` no longer replaces the target's own.
- **Patterns** that compile without the `u` flag (for example `\:`, valid only without it) are accepted, so DigitalOcean's tag operations are kept.
- Not done (minor, recorded): `!!bool yes`, `!!int 017`, `1_000` and similar tagged-scalar readings differ from PyYAML; a `$id` that scopes an inner `$ref` is refused.

- **Tool definition size limit raised to 1 MB** (was 512 KB) so it matches the importer's per-tool limit; a real Kubernetes Pod body is 559 KB expanded. Call arguments stay at 1 MB and request bodies at 10 MB.

## M3 seventh verification: fixes

- **The on-the-spot check is now truly small.** The size test counted only objects and arrays, so a 1.4 KB schema against 1 MB of zeros (or 140,000 `false` branches) could make millions of error records on the main thread, and two such calls crashed the server. It now counts every value (strings, numbers, booleans too) and allows at most 300 on each side, so the work and the number of errors are bounded by about 90,000. Anything bigger goes to the workers, which have time and memory limits and are killed (not the server) when they overrun.
- **Short `pattern`s are cheap too** (so imported tools, which often have patterns, are not refused during a flood): a pattern of at most 200 characters, with at most 10,000 characters of text in the arguments, runs on RE2 in the main thread. The on-the-spot checker uses RE2, the same engine as the workers (a test showed it was missing there: a catastrophic pattern took 56 s).
- Formats are not checked, and Ajv no longer logs about unknown ones on every call (`validateFormats: false`), so a user cannot fill the log with long format strings.
- Still open (deployment): the sign-up limit can be bypassed with a fake `X-Forwarded-For` header; to settle with M1-D4. Numeric credentials can still turn redacted JSON into invalid JSON.

## M2 eighth verification: fixes

- **One report entry per operation, and a cap.** A callbacks block or a list of header parameters shared by many operations (YAML aliases, path-level parameters) used to add one report entry per callback or parameter per operation (a million entries, a 129 MB answer, a 500 sent after the import was saved). Now: one skipped entry per operation for its callbacks (with a count and the first few names), one warning per operation for parameters that are not exposed, and the report is capped at 5,000 skipped entries and 1,000 warnings, ending with a count of the rest.
- **Per-server total.** An import is refused when the server would hold more than 100 MB of tool definitions (history included), so nine imports cannot make a server's tool list unreadable.
- **Path placeholders** are found with a pattern that cannot start a run across another `{` (the old one was quadratic on a path of open braces and ran outside the deadline), and a path longer than 4,096 characters skips the operation.
- **Python docstrings:** a parameter's continuation lines are collected and joined once (was quadratic).
- A server URL that is not kept now says so in the report. A pattern valid only without the `u` flag (`\:`) is rewritten without the needless escape so it is valid with the flag as well (it compiles in plain Ajv). `x-` extensions are copied as data, never followed as references.
- Heavy tests shrunk so they do not depend on machine load. Not done: `$id` scoping an inner `$ref` is still refused.

## M2 ninth verification: fixes, and the structural change

- **The OpenAPI parser now runs in an isolated worker (first a thread, see the correction below)** (`importers/openapi-isolated.ts`) with a 12-second time limit and a 1 GB memory limit; an import that overruns either is stopped by ending its worker, and the user gets a clear 400 (`import_timeout` or `import_too_large`) while the app keeps running. Two workers serve waiting imports round-robin across users; one user may have 2 imports in flight and 16 may wait. Reason: nine verification rounds each found another way for one upload to slow, freeze or (in round 9) kill the app (a path item shared by a YAML alias across 99 paths ran the process out of memory), and every fix before this was a patch on one door. The in-parser budgets and deadline stay as a first line, but the worker is what makes the whole class harmless.
- How the worker is built: `openapi-worker-entry.ts` and everything it imports are bundled by esbuild (`node scripts/build-import-worker.mjs`) into `openapi-worker-source.ts`, one string the app starts with `new Worker(..., {eval: true})`; it needs nothing from `node_modules` at run time. The generated file is committed; **a test fails if it is out of date**, so after changing `importers/`, `shared/` or `errors.ts` run the script. (`prettier` and `eslint` ignore the generated file.)
- **Specific findings:** unknown path-item fields and custom methods are one entry per path item when there are more than five (they were one per field per path); the skipped list is trimmed as it grows, not at the end; whole-spec warnings (security summary, server URL) come first so the 1,000-warning cap never hides them; imports into one server take turns (the server row is locked while checking), a server may hold at most 20,000 tools as well as 100 MB, and any import (Python too) at most 5,000 tools; `__all__` is built in place (quadratic before); more needless escapes (`\_`, `\ `) and `patternProperties` keys are rewritten, and a pattern that still is not strict gets a note; an unfilled server variable is reported.
- Not done: `\-` outside a class, and a lone `{`, are left as written (with a note); the Python importer still runs in one process (the app's 60 s limit applies).

- **Correction (same round): the import runs in a separate operating-system process, not a worker thread.** An M3 verification found that on Node 24 a worker thread that runs out of memory can abort the whole process even with `resourceLimits`, so a thread is not isolation. The shared `isolation/process-pool.ts` runs each job in a child `node` process with `--max-old-space-size`, kills it at the time limit, fails only that job if it dies, retires a child after 20 jobs (so slow growth never accumulates), serves callers round-robin and limits how many jobs one caller may have. The import child is still the generated esbuild bundle (`node -e <bundle>`), sending its answer over the process message channel. A test makes a child eat memory until it dies and checks the app and the pool carry on.

## M3 eighth verification: fixes

- **Checks run in child processes, not worker threads.** On Node 24 a worker thread that runs out of memory can abort the whole process even with `resourceLimits` (one `anyOf` of 140,000 `false` crashed the server in one call). The shared `isolation/process-pool.ts` runs each job in a child `node` process with `--max-old-space-size`, kills it at the time limit, and fails only that job if it dies, so the app survives. The argument checker uses it with 3 children (256 MB each, 2 s per check, 4 jobs per caller in flight, 64 waiting, round-robin across callers). The child recycles its Ajv instance every 200 compiles. The M2 import uses the same pool (see the M2 notes).
- **The on-the-spot path is small in every way that matters**, not only in the number of values: at most 300 values per side, no name longer than 100 characters (a long name is copied into generated code and into every error path), at most 20,000 characters of text per side (strings and names), lists up to 100 entries; patterns only when there are at most three, each at most 60 characters with repetition counts of at most 10, and at most 2,000 characters of text in the arguments (RE2's fallback matcher can take 64 ms on one 18-character pattern against 10,000 characters). A 1 MB string, a long key, a long name, or big patterns therefore go to a child process, where a time limit and a memory limit apply. The bound "300 x 300" assumed every pair costs the same; these limits are what make that true.
- **The on-the-spot checker no longer grows**: Ajv keeps every schema and function it compiles (`removeSchema` does not clear them), so the instance is replaced every 300 compiles or when the cache holds 64 schemas; compiled checks are cached by schema text, so a tool called repeatedly compiles once.
- Still open, minor: numeric credentials can corrupt redacted JSON; an `$id` inside an `x-` extension is registered in the child's Ajv (it is recycled, and no way to use it against another user was found); the sign-up limit bypass via `X-Forwarded-For` (deployment, with M1-D4).

## M2 tenth verification: fixes

- **The child's source is a file, not a command-line argument.** Linux refuses a single argument over 128 KB and the import child's source is about 750 KB, so on Linux every import would have failed. The pool now writes the source once to a private temporary directory and runs `node <file>`. (A test starts a child whose source is over 400 KB. Not run on Linux itself: there is no Linux host here.)
- **Deep nesting behaves as in the main process:** children start with `--stack-size=2000`, so a schema 100 levels deep no longer refuses the whole spec.
- **Pool hygiene:** a child that dies while idle is dropped, so the next job does not fail on it; a child ends itself when its parent goes away (even after SIGKILL), so no orphan keeps burning CPU; a job that waits more than 30 s (10 s for argument checks) is refused as busy instead of waiting for ever.
- **Report:** skipped items are always counted after the list is trimmed (an "and N more" entry whenever any are missing, and the count includes those dropped while parsing); the 100 MB per-server limit counts bytes, not characters.
- **Python imports:** one at a time per user and at most three at once (the importer is one shared service); more get `502 busy`.
- **Residual, inherent to a shared pool:** a handful of accounts that each keep slow uploads running can fill the import pool and make other users' imports wait or get `502 busy` for as long as they keep doing it. The fairness rules limit it to a few accounts' worth; the real answer is limiting sign-ups (the `X-Forwarded-For` bypass of the sign-up limit is a deployment matter, to settle with M1-D4) and, later, per-workspace quotas.

## Process pool: fixes from the ninth M3 verification

- **The pool could signal its own process group.** When the system refused to start a child (too many open files), `spawn` returned a half-made child with no pid, and `child.kill()` on it makes Node signal pid 0, which is the caller's whole process group: the app, the shell that started it and anything beside it. Now `kill` is called only when the child has a pid, a start that failed is treated as a failed job (not as a child to kill), and a failure while starting a job frees the slot and the caller's allowance (before, the slot stayed busy for good). A test makes the temporary folder impossible to create and checks that four failures in a row do not use up the slot.
- **A busy child could outlive the app.** A child stuck in a long synchronous loop cannot hear that its parent has gone (`disconnect` needs its event loop), so children are started through `sh -c 'ulimit -t 300; exec node ...'`: the kernel ends a child after 300 CPU-seconds, so a SIGKILLed app leaves an orphan burning CPU for at most that long. A test sets the limit to one second and checks that the kernel ends a spinning child that nobody else kills.
- **Memory outside the V8 heap.** `--max-old-space-size` limits only the JavaScript heap; RE2's compiled patterns live in native memory. Children now retire when their resident memory is large (argument checks above 300 MB, imports above 1 GB), so growth never accumulates across jobs.
- The pool's temporary folder (`toolsmith-child-*`) is removed when the app exits normally.

## M3 ninth verification: fixes

- **Patterns on the on-the-spot path** are allowed only next to at most 300 bytes of argument text (UTF-8 bytes, not characters): RE2's cost is the size of the pattern's program times the text in bytes, and three small nested-count patterns took one second on 2,000 CJK characters (6 KB). Anything else with a pattern goes to a child process.
- **The on-the-spot checker reports the first error only** (`allErrors: false`): with every error collected, the number of errors times the length of their paths (a 100-character `~` key repeated 100 levels deep, each `~` escaped twice) reached 360 million characters in one call. The child-process path still collects up to 20 errors, so an invalid call on a simple schema now shows one problem at a time, and on a complex one up to twenty.
- **Children retire when their resident memory is large** (argument checks above 300 MB): RE2's compiled patterns live outside the heap limit, and a child would otherwise keep 260 MB per slow call until it was recycled.
- The pool fixes (never signal pid 0, free a slot on a failed start, kernel CPU limit for orphans, temp folder removed on exit) are described under "Process pool: fixes from the ninth M3 verification".
- Still open, minor: a wrong working directory makes every child check fail with a misleading message (the standalone `server.js` sets its own, so normal starts are fine); one user filling a child with compiles can make another's check fail a few percent of the time (bounded: children recycle); numeric credentials can corrupt redacted JSON; the seven theoretical scrubber encodings; the sign-up limit bypass (deployment, with M1-D4).

## M2 eleventh verification: fixes

The eleventh verification passed all four Done-when items and all three verification steps (18 real specs matched an independent reading; about 9,100 saved schemas agreed with their originals on sample values); it failed only on two extra defects:

- **The pool's source file was never written again.** The path was remembered before the file was written, so one failed write (too many open files at the first start), or a temporary-folder cleaner removing the file, disabled every import until restart, and the user was told the spec needed too much memory. Now the file is checked before every start and rewritten if missing, a failed write removes its folder and is retried, a start that cannot happen at all is reported as its own result (`import_unavailable`, 502, "could not start a worker process; try again later"), and when there is no `/bin/sh` (a minimal container image) the child starts directly, without the CPU limit. A test removes the folder contents between two jobs.
- **Python imports: three accounts could lock everyone out.** The importer analysed every function before refusing a 350,000-function upload, so each doomed upload held a slot for 10 to 26 seconds, and there was no queue. Now: an upload that defines more than 25,000 functions is refused at once, before it reaches the importer (a cheap linear count); a user still gets one import at a time (counted while waiting too); and when all three shared slots are busy an import waits up to 30 seconds (at most 20 waiting) instead of being refused immediately.
- Still inherent to shared capacity: enough free accounts that each keep real work running can still make others wait or be told busy; the answer is limiting sign-ups (the `X-Forwarded-For` bypass, deployment, with M1-D4) and later per-workspace quotas.
- Noted, not changed: temporary folders left by a SIGKILLed app; `--stack-size=2000` segfaults under a 1 MB stack limit (`ulimit -s 1024`); a busy answer is 502 rather than 429; a Python `set[int]` loses its no-duplicates meaning; `deprecated` is dropped without a note.

## M2 twelfth verification: fix

The twelfth verification passed D1-D4 and V1-V3 again (22 real specs against an independent reading; 16,338 schemas compared on sample values with one disagreement that follows the OpenAPI 3.0.3 rule) and F2 in every form tried. It failed only because the app's 25,000-`def` pre-count (a text pattern) could be walked around with a form feed, a backslash line continuation or a byte-order mark, so three accounts could again keep the Python importer busy with hundreds of thousands of functions; and repo imports skipped the pre-count altogether.

- **The limit is now enforced by the importer itself**, after Python's own parser has read the files: more than 25,000 functions of any kind (`ast.FunctionDef` / `AsyncFunctionDef`, nested or not) is refused with a 400 naming the problem, before any definition is built. No spelling can get past Python's parser, and the repo import path is covered the same way. The app's pattern count stays as a cheap first filter that avoids sending the upload at all.
- Pool: the child's source file is also checked for its size (an emptied file is written again); an `error` event from a failed start is always listened for (no uncaught exception); the temporary folder is registered before anything is written, so a failed write leaves nothing behind even when removing it fails; and the import child retires after 120 CPU-seconds, well before the kernel's 300 CPU-second limit could end it in the middle of a job.
- Noted, not changed: children orphaned by a SIGKILL of the app are ended by the kernel's CPU limit after at most 300 CPU-seconds; requests the client abandoned still run to completion.

## M3 tenth verification: fixes

The tenth verification passed everything user-facing and every attempt-9 repro (the process-group kill, orphans bounded by the kernel CPU limit, memory retirement, the CJK and `~` cases), and failed on one thing: three 58-character patterns with nested counts, `^(?:(?:(?:.?x16){10}){10}){10}$`, cost about 200 ms of main-thread time per call on the on-the-spot path (a 296-byte string, all patterns matching, so stopping at the first error did not help).

- **A pattern is on the on-the-spot path only if none of its groups is quantified.** Nested repetition (a quantified group inside another) is what makes a short pattern's program huge. Patterns such as `^[A-Z]{3}-[0-9]{4}$` or `^(foo|bar)$` stay on the spot; `^(a+)+$`, `^(?:ab)*$` and anything with a `)` followed by `* + ? {` go to a child process, where the time and memory limits apply. Escapes and character classes are set aside before the check. The earlier limits stay (at most three patterns, 60 characters, counts up to 10, 300 bytes of argument text).
- **Children retire after 120 CPU-seconds** (both the argument checker and the import child), well before the kernel's 300 CPU-second limit could end one in the middle of a legitimate job (a false 502 reproduced twice in a 380-second run).
- An argument-checker start that cannot happen is reported as `checker_unavailable` (502) instead of "too large".
- **Why there is still no per-user cap on the on-the-spot path:** it runs in one synchronous step on the main thread, so parallel calls queue behind each other rather than overlap; what matters is the cost of one call, which the limits above bound (every inline combination tried in the last three rounds stayed under about 75 ms).
- Noted, not changed: the first error only on the on-the-spot path; children orphaned by a hard kill end after at most 300 CPU-seconds.

## Process pool: scheduling by recent failures, and a start allowance

- **Callers whose jobs keep failing are served last.** Each timeout or crash a caller's job causes adds a penalty that fades by half every minute. The pool serves the waiting caller with the lowest penalty first (ties keep their turn order), and when the queue is full a caller with a clean record takes the place of the newest waiting job of the most penalised caller (that job is refused as busy). This is what keeps ordinary tools working while accounts flood the pool with deliberately slow work: the flood punishes itself. Two tests cover the order and the eviction.
- **A freshly started child gets 2 seconds more for its first job**, because the job's clock used to run while the process was still starting, which could fail a trivial job on a loaded machine.

## M3 eleventh verification: fix

The eleventh verification passed everything else (CPU retirement over 2,017 calls in 400 s, failed starts reported without a crash, orphans ended by the kernel, the process group safe at a low `ulimit -n`) and found the text-based pattern rule fooled: `^\Q[\E(?:(?:(?:.?x14){10}){10}){10}]` reads to the rule as one character class, `[` to `]`, with no quantified group, while RE2 reads `\Q[\E` as a literal `[`, the same three-level nested repetition as before, and a literal `]`. (Three such patterns on 296 bytes cost 138 ms per call; ten parallel calls froze the app 1.3 s.)

- **Decision: no pattern is ever checked on the spot.** A pattern's cost cannot be judged from its text (quoting, flags and engine differences let any text check be fooled), so every schema with a `pattern` goes to a child process. The text rule and its limits were removed rather than patched again.
- **The price, and why it is now small:** ordinary tools with a pattern (about 9% of short patterns in real specs have a group; most imported tools with any pattern) now use the shared child pool. During a flood those tools used to be refused as busy; the pool now serves callers by recent failures and lets a caller with a clean record take the place of a penalised caller's waiting job (see "Process pool: scheduling by recent failures"), so a flood of slow work punishes itself instead of the ordinary tools. A flood by accounts whose jobs do NOT time out or crash (always fast, always valid) is by definition not harmful to others beyond sharing capacity.
- Noted, unchanged: the Path box in the tool form starts with `/` (the form collapses a leading `//` on save; the verifier typed over it by hand); the first error only on the on-the-spot path.

## M2 thirteenth verification: fixes

The thirteenth verification passed D1-D4 and V1-V3 again (24 real specs; 16,476 schemas compared with the same single PagerDuty disagreement that follows the OpenAPI 3.0.3 rule) and confirmed the function cap for every spelling and for repo imports. It failed because the expensive part was never the functions: parsing 10 MB of attacker-shaped valid Python (millions of tiny statements) costs 14-17 CPU-seconds and 4-5 GB in the importer, and three accounts could keep the service busy that way; the app giving up at 60 s did not stop the importer's work.

- **The Python analysis now runs in its own process with limits** (`importer-python/.../isolated.py`), the same idea as the OpenAPI side. Each request starts a child process that sets a CPU-time limit (40 s, enforced by the kernel) and, where the system enforces it, an address-space limit (3 GB); the parent waits at most 45 s and then kills the child, so a request the app has given up on stops using the CPU; at most three analyses run at once and a request waits up to 30 s for a place (then `503 busy`). An analysis that is stopped gives `400 too_complex` ("import them in smaller parts"). A test makes the kernel end a child that goes over a one-second CPU limit.
- **The function count walks statement lists only** (a function can appear nowhere else), which is far cheaper than visiting every expression node.
- **OpenAPI pool:** the parser's own deadline refusal ("took too long", a plain 400 after about 8 s) now counts against the caller like a timeout (before, a spec that stopped at the deadline cost nothing, so such floods never got penalised).
- **Files:** an import stores only the files that a created tool points at (an import that creates no tool stored its files, and the 100 MB server limit counted only tool definitions, so comment-only files could fill the database). The walkthrough step that checks "changing an already-imported file is refused" now uses a changed file that still defines a tool.
- **Python output is bounded:** a generated tool over 1 MB is skipped, skipped items are capped at 5,000 and warnings at 1,000, each ending with a count of the rest (80,000-parameter functions produced 800,000 warnings and a 68 MB answer).
- Noted, not changed: the memory limit is enforced on Linux but not on macOS (the CPU limit and the deadline are); the function-cap error names the first file with line 0, not a real place; a penalised caller whose jobs merely time out once is served last for a few minutes; the pool's penalty map is cleared when it passes 10,000 callers.

## Process pool scheduling: by cost, with real wait limits (from the twelfth M3 verification)

The twelfth M3 verification found two real problems in the failure-penalty scheduler: (A12a) a caller with a single timeout stayed behind every clean caller for hours (a penalty halves each minute but never reaches zero) and, while behind, its job waited with no limit, because the maximum wait was only checked when a job was taken from the queue; and (A12b) a flood whose jobs finish just under the time limit is never penalised, so 20 accounts looping 0.9-second checks refused 96% of an ordinary pattern tool's calls. The earlier claim in these notes that the scheduler makes any flood "punish itself" was wrong for that case.

- **Priority is now recent cost, not only failures.** Each caller's priority is the seconds its finished jobs held a child (fading by half every 30 seconds) plus five per timeout or crash (fading by half every minute); values under 0.05 count as zero, so an old failure stops mattering after a few minutes. The waiting caller with the lowest priority is served first, and when the queue is full a caller whose priority is lower by more than half a second takes the place of the newest waiting job of the costliest caller. A flood of slow-but-valid jobs now ranks behind an ordinary check (a few milliseconds) without needing any timeout.
- **No starvation:** every fifth job goes to whoever has waited longest, whatever its priority.
- **The wait limit is a timer per job**, started when the job is queued: a job that is never picked is refused (as busy) after `maxWaitMs`, and it frees its place for its caller.
- Honest limit that remains: shared capacity is shared. If very many accounts each keep a stream of valid, moderately slow work going, ordinary calls wait behind part of it (they go first, but there are only three children, and each running job takes its full time) and, past the queue size, may be refused; the answer to that is limiting sign-ups (deployment, with M1-D4) and later per-workspace quotas, not more scheduling.
- Tests: the order by cost, the fading of cost, and a waiting job being refused on time even if never picked.

## M4: real-model run

`scripts/test_M4_real_models.sh` runs Try Chat against the real Sonnet 5.5 and Haiku 5.5 with a four-tool task and passed for both (see the M4 handoff). The key comes from the environment or `.env` (this checkout, or the main checkout when run from a worktree) and is never printed. The script spends a small amount of API usage per run.

## M4 on Linux: the bubblewrap backend

Run for the first time on Linux (Docker, `scripts/test_sandbox_linux.sh`). It confined the tool correctly; what differed from macOS, and how the tests now treat it:

- Under bubblewrap the tool gets its own empty `/tmp` (a private memory-backed folder discarded at exit), so listing or writing `/tmp` is allowed but shows and changes nothing of the host's. The test now requires that only for macOS and checks on both that the host's `/tmp` is unchanged.
- A UDP send "succeeds" into the tool's own private network where nothing listens, and a shell or a fork can start inside the same empty offline box (macOS blocked both outright). The test now checks that a host-side TCP and UDP listener receive nothing, on both backends.
- bubblewrap sets `PWD=/work` itself; the environment check allows that one name.
- The macOS-only write test now also accepts `FileNotFoundError` (the host's `/tmp` is not visible at all under bubblewrap) and still requires the host file to be unchanged.
- Known and accepted: the tool can start subprocesses and write to its private `/tmp` and `/work` inside the box; it cannot reach anything of the host or the network. A process-count and size cap for these (and for tmpfs memory) belongs to the production runtime (gVisor / container limits), not yet tested.

## M5: publish to a live endpoint

- **OD-5 resolved: MCP specification revision 2026-07-28 over Streamable HTTP.** It is the latest dated (non-draft) revision in the specification repository on 2026-12-11 (the repository also lists 2025-11-25, 2025-06-18, 2025-03-26, 2024-11-05 and `draft`). The official Go SDK `github.com/modelcontextprotocol/go-sdk` v1.9.1 supports it and answers older clients with the highest revision both sides support. The gateway runs the transport **stateless** with JSON responses: every HTTP request stands alone, so a rollback applies to the next request and no session can hold an old tool list.
- **OD-4 resolved in practice: the two reference clients are the official Go SDK client (`gateway/cmd/mcpclient`, built on the SDK's client) and the MCP Inspector CLI**, pinned to `@modelcontextprotocol/inspector@1.0.7` (2026-11-27, more than two weeks old when pinned). `scripts/test_M5_walkthrough.sh` drives both.
- **The gateway holds no credentials and no database.** It speaks MCP, checks the access key by asking the app (`/api/internal/gateway/resolve`), and runs tools by asking the app (`/api/internal/gateway/call`). The app runs them through `runDefinition`, the same function Try Chat and the playground use (REST adapter with vault credentials and scrubbing, Python through the sandbox worker). So the vault key stays in one process and every adapter fix applies everywhere. The internal routes need `Authorization: Bearer $GATEWAY_TOKEN` (constant-time compare) and answer 404 when no token is configured; they must not be reachable from the internet (deployment: private network only).
- **Publishing is a data change.** `server_versions` rows (immutable bundle: tool definitions with secret *references*, the Python files copied at publish because `server_files` is mutable, the pinned requirements) and `servers.live_version`. Rollback updates that one column, so there is no moment with no live version. A call is pinned to the version resolved in its own HTTP request; bundles never change, so a call that began on version 2 finishes on version 2 whatever the pointer does.
- **Access keys:** `tsk_` + 32 random bytes (base64url), shown once, stored as a SHA-256 hash (high-entropy keys need no slow hash), scoped to one server, revocable. Every failure (no key, malformed, unknown, revoked, another server's, server not published, server does not exist) is the same 401, so a caller learns nothing about which servers exist.
- **Publish checks:** at least one tool; every referenced vault secret exists in the server's workspace (a missing one is refused with its name, instead of failing on the first call).
- **Deviation from the plan text (M5-T4): pinned dependencies are a read-only package folder, not a container image.** Exact pins only (`name==1.2.3`, no ranges, URLs or options), installed by the sandbox worker outside the sandbox from wheels only (`uv pip install --target --no-deps --only-binary :all:`, so no package's setup code runs), into a folder named by the SHA-256 of the sorted pins, then mounted read-only inside the same confinement (a Seatbelt read allowance, or a bubblewrap `--ro-bind`). `--no-deps` makes the folder hold exactly what was pinned, so the user lists every package (like `pip freeze`); this is what makes it reproducible. Each call carries the pins and the worker builds the folder if it is missing (cached afterwards), so a published version still works after the worker is replaced; the first call after that can be slow. The container-image form belongs with gVisor in the production runtime (OD-2) and is built from the same pins.
- **A bug found and fixed on the way:** `executePython` called the async argument validation without `await`, so arguments of Python tools were never checked and a failure surfaced as an unhandled rejection (present since M4). Python tools now reject bad arguments with `invalid_arguments`, as REST tools do. Covered by `test_M5_T3_bad_arguments_and_unknown_tools_are_reported_to_the_agent`.
- **Known limits (not defects):** per-key rate limits and quotas are not built (P1); the gateway asks the app on every MCP request, so each client session costs two or three app round trips (a cache can follow once keys can be revoked with notification); `tools/list` shows every tool of the live version (no per-key tool filtering); GET and DELETE on the MCP path are refused (405) because the transport is stateless; the app's own bundle cache holds up to 16 versions with at most 2 MB of files each (larger ones are read from the database on every call).

## M6: export and security score

- **The export is a zip of a plain Node.js project** (`GET /api/v1/servers/<id>/export`): `server.js` (no build step) on the official `@modelcontextprotocol/sdk` pinned at 1.32.2 (the 1.x line; 2.x exists but 1.x is the long-established API and was more than two weeks old when pinned) and `ajv` 8.20.0, `tools.json`, `secrets.json` (credential names, types, public facts and variable names, no values), `python/` (the files and the same harness the sandbox uses), `requirements.txt`, `.env.example`, `README.md`, `Dockerfile`, ignore files. It speaks MCP over stdio, or Streamable HTTP with `--http` (stateless, JSON responses; refuses to start without `MCP_AUTH_TOKEN`, listens on 127.0.0.1).
- **Credentials are environment variables** `TS_SECRET_<NAME>_<PART>` (bearer: TOKEN; API key: VALUE; basic: USERNAME and PASSWORD; two secret names that normalise the same get a numeric suffix). The export reads only a secret's name, type and public facts from the database, never its ciphertext. A variable that is unset or empty is a clear error naming it, and no request goes out.
- **Behaves as the playground did** because it is a port of the same rules (request building, credential placement, no redirects, 1 MB cap, scrubbing, answer text shape) and checked by comparing, call by call, what the upstream API itself logged for the playground and for the export. Python tools run through the sandbox's harness (copied; a test checks the copy is identical).
- **Differences stated in the README:** `pattern` is checked with the JavaScript regular-expression engine (the app uses RE2); private addresses are not blocked (the server runs on the user's own machine); no queues or per-user limits; **Python tools are not confined** (Toolsmith's sandbox is not part of the export), so the README says to run such a server in the included non-root container or where that is acceptable. Python tools need Python 3.10 or newer (the harness uses the 3.10 form of `traceback.format_exception`).
- **No lockfile in the export:** the project pins its two direct dependencies exactly but cannot ship a `package-lock.json` (it is made by installing). The README does not claim a reproducible tree; users are expected to commit the lock after `npm install`.
- **Security score v1** (`docs/security-score.md`): eight automatable checks of the SlowMist MCP Security Checklist, weighted High 3 and Medium 2, scored by the share of units that pass over the checks that apply to the server; findings carry the checklist item, a link to its section, a fix and the points they cost, which add up to the points lost. The 57 items of the checklist's server part are each either scored, listed as provided by the platform (and where that is tested), or listed as not covered with the reason. It shows on the server page and refreshes when the tools change. The score never reads credentials: it sees definitions (which hold only vault names), Python files, pins and access-key ages.
- **Known limits:** the checks are pattern and structure checks, not program analysis (see `docs/security-score.md`); `dependency-management` knows only a few import-to-package name differences; the score of a server with only unconstrained OpenAPI inputs will be low, which is true and not a defect (it says which inputs to limit); exports are not signed.

## After the first independent verification of M1, and the second of M4 and the first of M6 (branch `mvp`)

These three verifiers all failed; this is what was fixed and what was not. The fixes are on the `mvp` branch, which is `m6-export` plus these changes (and, once verified, the M2 fixes).

### M1 (verification M1-1)

- **F1 a credential could be saved inside a tool's URL** (`http://admin:password@host`, `?api_key=abc123`): the app refused it only when the tool was called, so the credential was already in every saved version, API answer and published bundle. Saving such a tool is now refused (`toolDefinitionSchema`: a user name or password in the base URL, or a query parameter named `api_key`, `token`, `secret`, `password`, `key`, `signature` and similar with a literal value in the base URL or the path; a `{placeholder}` value is an input and allowed). The call-time check stays as a second line.
- **F2 names had no size limit** (a 50 MB sign-up name raised the app's memory by 0.6 GB): the sign-up and sign-in endpoint reads at most 64 KB; names, slugs and workspace names are at most 100 characters and e-mail addresses 254 (a Better Auth hook); the tRPC endpoint reads at most 10 MB, like the REST routes (F9).
- **F3 a wrong or missing vault key showed up late, as a generic 500**: the app now checks the key when it starts (`assertVaultKey`): a missing or short key stops it with a clear message, and so does a key that cannot open the stored secrets. Key rotation is still not built (the stored key version is always 1); that is a limit, not a fix.
- **F4 a public fallback signing secret in production**: with data kept on disk or in Postgres the app refuses to start without `BETTER_AUTH_SECRET` (the throwaway in-memory development instance may still use the fallback).
- **F5 no sign-out button**: added to the dashboard.
- **F7 no Origin check on REST and tRPC changes**: a request that carries an `Origin` other than the app's own is refused with 403; requests without one (scripts) pass. **F8** a NUL character in a name or id is a 400, and **F11** two simultaneous creates of one name give the loser a 409 instead of a 500 (a database error is mapped; `db-errors.ts`).
- **Not changed, and said so:** F6 sign-up says whether an e-mail already has an account (the usual trade-off of showing a clear sign-up error; a fix needs e-mail verification, which needs a mail service); F10 the auth library's workspace endpoints answer a real workspace id differently from a made-up one (ids are 32 random characters); workspace roles are not enforced (any member can rotate or delete every secret) and invitations can be accepted without e-mail verification (both belong with P2 governance); session tokens are stored unhashed; failed database queries are logged with their values (no credential reaches a query, but the log is not a safe place for user text). `make test` can fail one load-sensitive M2 timing test on a loaded machine; it passes alone.

### M4 (verification M4-2)

- **F1 (critical) on Linux a tool could escape bubblewrap's read-only mounts when the worker ran as root** (the container default, and how `scripts/test_sandbox_linux.sh` ran it): bubblewrap kept the caller's capabilities, so the tool could remount the read-only Python install as writable and plant code that every later call, of every user, then ran. bubblewrap now runs the tool in its own user namespace as `nobody` (65534) with `--cap-drop ALL`. A test (run as root in the Linux container) checks that the tool's `CapEff` is 0, its uid is not 0, and a remount is refused. The 63 Linux tests pass as root.
- **F2 a tool call that ran was not shown when the model API failed afterwards** (a 529 or a dropped connection): the reply is now a normal answer with `stopReason: "model_error"`, the chat's id and the full trace, and says the model failed after the tool calls ran. If no tool had run, it is still a 502 error.
- **F3 the base64 of the whole Authorization header passed the scrubber**: the list of spellings now includes `Bearer <token>` and `Basic <base64>`, each with its base64 forms (`needles.ts`, used by the app and by exports).
- **F4** the page says when tools were left out (limit 128). **F5** only 16 tool calls run for one model answer; the others get a "not run" result the model can see (the 8-step limit counted only model calls). **F6** a tool that leaves a folder where its result file should be is an ordinary failed call, not a 500 from the worker. **F7** a chat id that is not yours is "not found" even while that chat is busy (before it said "busy").
- **Not changed:** F8 a trace entry for an unreachable upstream does not show the URL (it is left out on purpose: a URL can carry a credential in other tools; the error code says what happened); F9 zombie processes in the test container (run with `docker run --init`; the test script's container is throw-away); F10 a load-sensitive test.

### M6 (verification M6-1)

- **F1 exported servers showed credentials the playground hides** (a PHP-style escaped `\/`, URL-search-parameter spelling, `\u` escapes, HTML entities, base64url; the basic-auth user name): the exported server used its own short list. The app's own scrubber (`scrub.ts`) and the shared spelling list (`needles.ts`) are now **bundled into every export** as `scrub.js` and used the same way as in the app (scrub the whole text, then cut), so they cannot drift apart. A test loads the exported `scrub.js` and checks five spellings.
- **F2 a finding in a Python file could never be fixed** (removing the tool left the file and its finding; a corrected file was refused with 409): the Python checks and the export now look only at files that active tools use (the tool's file and everything it imports, all the way down); and a changed file is accepted when no active tool uses it (it replaces the old one). While a tool uses a file, a changed file is still refused.
- **F3 points did not add up** (30 points of findings for 25 lost with 150 tools; 0.0 each with 2,000): points keep four decimals; the panel shows "<0.1" for tiny ones.
- **F4** `format` alone no longer counts as a limit on a text input (neither the playground nor an export checks formats). **F5** `from __future__ import …` is the standard library. **F8** an empty server has no score even with access keys; `docs/security-score.md` was corrected: what is "provided" is stated exactly (data encryption and access control are only partly provided), the Resources Security items are not applicable (a Toolsmith server serves tools only), duplicate checklist names are explained, and the pattern limits the verifier found are listed.
- **F6 (Python tools in an export):** results over 1 MB are refused, a call's whole process group is killed after the call, and a scratch folder that cannot be removed no longer fails the call. **F7 (HTTP mode):** only POST is served (405 otherwise), and a 413 closes the connection. **F9** a server name with line breaks is one line in the README.
- **Not changed:** the timeout and "no result" messages of exported Python tools are worded differently from the sandbox's; credential-shaped text typed into a tool name or description is exported as typed (the score flags definitions that contain credentials).
## M2 fourteenth verification: fixes

The fourteenth verification passed D1-D3, V1 and V2 (24 real specs; 16,482 schemas) and found four defects and a narrow D4 failure:

- **D4 (skipped items hidden):** the new cap of 5,000 skipped items hid 7,800 of the 12,800 skips of a real, legitimate 9 MB stdlib upload. The cap for Python imports is now 30,000 (a legitimate upload is bounded to 25,000 functions, so every skip is shown); OpenAPI keeps 5,000 with a count of the rest.
- **F4 (helper files dropped):** the previous rule kept only files that a tool points at, which silently dropped helper modules and package files that tools import. Now an import that creates at least one tool keeps all of its files; one that creates nothing keeps none.
- **F3 (storage without tools):** "creates a tool" now means a tool that will really be created (a name already on the server, or repeated in the import, does not count), decided before any file is stored, and the 100 MB server limit counts stored files as well as tool definitions. A test covers both.
- **F1 (Python availability):** the per-analysis budget is now shorter than the app's wait: 15 CPU-seconds (about ten times what the largest real upload needs; it was 40, longer than the 30 s wait), a 20-second deadline, and a memory limit that works on macOS too (the parent reads the child's resident memory every half second and stops it above 3 GB; the address-space limit only works on Linux). Three accounts can therefore hold a slot for at most 15-20 seconds, not 40-45.
- **F2 (OpenAPI pool at 10 and 20 accounts):** callers that have never finished a job cost nothing, so a crowd of such accounts all tied with a newcomer. A caller that already has a job running on a child now ranks behind every caller with nothing running (priority +2 per running job), and equal priorities go to whoever has waited longest rather than to whoever is first in a list. A test shows a newcomer going before callers that already have a job running.
- Still the honest limit: three children serve everyone, so very many accounts that each keep valid, slow work going can still make others wait or be refused; the real answer is limiting sign-ups (the `X-Forwarded-For` bypass of the sign-up limit is deployment, with M1-D4) and per-workspace quotas.

## M2 fifteenth verification: fixes

The fifteenth verification passed D1-D4, V1-V3, the storage rule and the Python limits (all 12,800 skips of a real 9 MB upload now listed; helper files kept; files counted in the 100 MB limit; the 15 CPU-second, 20-second and memory limits work on macOS) and failed on one defect: OpenAPI availability under floods of specs that time out or are refused at the parser's deadline. Jobs that never run, or run and fail, cost an account nothing, so 20 fixed accounts (or 40 alternating) crowded out everyone else; floods of valid slow specs were handled well.

- **A job that never got to run now costs its caller.** A job that expires in the queue adds 0.5 to its caller's failure score, an eviction 0.3, and a refused submission 0.2 (a timeout or crash still adds 1; the score fades by half every minute and counts five times as much as a second of child time). A crowd of accounts that keep jobs in the queue until they expire, or keep being turned away, therefore ranks behind a newcomer, and when the queue is full a newcomer takes the place of the newest waiting job of the costliest caller instead of being turned away at once. A test shows a crowd whose jobs never run losing a place to a newcomer.
- **A changed file is refused (409) even when the import creates no tool**, as before; it was silently ignored. Files are still stored only when the import creates at least one tool.
- Still the honest limit: only a fresh account for every upload escapes any per-account accounting, which only limiting sign-ups can close (the `X-Forwarded-For` bypass of the sign-up limit is deployment, with M1-D4). Noted: memory on macOS can reach about 3.45 GB per analysis before the check stops it and the check does nothing if `ps` cannot run; a busy answer is a 502 rather than a 429.

## M2 sixteenth verification: fixes

The sixteenth verification passed D1-D4, V1-V3 and the storage rule, and failed on two defects.

- **F2: being refused made an honest caller rank behind a flood.** When 20+ accounts filled the queue with jobs that had not run yet, they all ranked as innocent as a newcomer (priority 0), so the newcomer was refused at once, was charged 0.2 for it, and each retry raised its own rank until it sat behind the attackers (honest user 0/41 against a stranger's 4/10). Two changes: a caller turned away because the *queue* is full is no longer charged (the per-caller limit still is), and every job a caller has waiting adds 1 to its priority, so the owners of a full queue rank behind a newcomer and a newcomer takes a place from the worst of them. A test fills the queue with accounts that only wait and checks a newcomer is queued, not refused.
- **F3: a new import's files were counted twice** against the 100 MB limit (stored first, summed, then added again). Only the new definitions are added now. A test imports two 40 MB files into one server and both succeed.
- **N4 (penalty amnesty):** at 10,000 entries the whole failure map was cleared. It now drops faded entries first and then the oldest, never everything.
- **N5:** a `.env` symlink to the owner's machine had been committed. It is untracked, `.env` files are git-ignored, and `.env.example` is added.
- Not changed: the cold start in the first seconds of a 20+ account flood (and floods using a new account every upload) is the documented sign-up limit. The Ably Control spec refusal is correct YAML behaviour.

## M2 seventeenth verification: fixes

The seventeenth verification passed D1-D4, V1-V3, the storage rule, the 100 MB count (F3) and the `.env` cleanup, and the attempt-16 flood shapes now pass completely. It failed on one defect (F4) and noted one weakness (N3).

- **F4: expiring in the queue cost the caller, so a caller stuck behind a flood ranked with the flood.** With 20-40 accounts each keeping one timing-out import going, a known victim's job tied with the attackers' (each waiting job adds 1), lost on age, expired, was charged 0.5 for it, and ranked behind the attackers from then on (0 of 3 against a stranger's 4 of 5). The same mistake as the refusal charge in attempt 16, through a different door. The rule is now simple: **only what a caller's own jobs did costs it anything** (child-seconds, a timeout or crash, going over its own per-caller limit). Waiting until expiry and being evicted from a full queue no longer cost anything, because they are caused by other callers' load. A test shows a caller whose job expired in the queue ranks like a newcomer afterwards.
- **N3: the record trim dropped the longest-standing (costliest) records first.** At 10,000 entries it now drops faded records, then the cheapest ones, so the callers that cost the most are the last to be forgotten.
- Consequence, stated plainly: with no cost against anyone, accounts whose jobs sit in the queue and never run are served first come, first served, like any newcomer, and each job that does run (or times out) is charged. Waiting behind a flood of single-job accounts therefore takes as long for a known account as for a stranger; that is the cold-start limit already documented, and only limiting sign-ups (M1-D4) closes it fully.

## M2 eighteenth verification: fixes

The eighteenth verification passed D1-D4, V1-V3, the storage rule, F3, the `.env` cleanup and the record trim, and failed on two OpenAPI availability problems.

- **F6 (a regression from attempt 17's fix): accounts that cost nothing threw each other out of a full queue for ever.** A newcomer was ranked before its own job counted, so it scored 0 while every waiting job scored 1, and any account could throw out another's job; the thrown-out account, no longer charged, did the same straight back. 40 alternating accounts locked out everyone, strangers included (0/34). Fix: the newcomer is ranked as if its own job were already queued (+1), so a place is taken only from a caller that holds more than one place or has cost clearly more. Callers that cost the same never throw each other out. A full queue of equal single-job callers turns a newcomer away (not charged). The two tests that expected a newcomer to displace any waiting account were replaced by two that state the new rule.
- **F5 (part): a caller was charged for a child process restarting.** After another caller's timeout killed a child, the next job started a fresh one and its caller was charged about a second for the start. The first 1.5 seconds of a job on a fresh child are no longer charged.
- **F5 (the rest) is not fixed, and is stated as a limit.** Accounts that have never had a job run cost nothing, so for as long as it takes each of them to run once (4-6 minutes for 40 accounts sending 12-second imports through 2 children) they rank like a stranger, ahead of any known account with even a small cost. Making them rank behind needs a charge for waiting, which is exactly what punished callers stuck behind a flood (F2, F4). With per-account accounting only, the two goals conflict: favour the known honest account, or never punish waiting. Closing it needs limiting how many accounts one person can create (M1-D4), a per-network or per-organisation limit, or a bigger pool, which are deployment and capacity choices.
- Noted: the parser's 5-second deadline is clock time, not CPU time, so on a loaded machine a valid slow spec can be refused as "too long" and the caller charged; unchanged.

## M2 nineteenth verification: fixes

The nineteenth verification passed D1-D4, V1-V3, the storage rule, F3, the `.env` cleanup, and confirmed that a caller is no longer charged for waiting, eviction, a full queue or a child restart. It failed on two things.

- **F6 (the queue stayed in the hands of a flood, everyone shut out, strangers included):** the rule "only an owner clearly worse than a newcomer loses a place" was right, but a failure faded by half every minute, so a few minutes after an account's timeout it looked as cheap as a newcomer again. Accounts that had already run refilled the queue as fast as it emptied, and nobody could be evicted. **A failure (a timeout or a crash) now fades by half every ten minutes** (it was one minute). An account that has timed out stays evictable for about half an hour, longer than the flood runs, so a newcomer or a known cheap caller can take a place from it. Seconds spent on a child still fade by half every 30 seconds (they measure load now, not abuse). A test checks that a newcomer takes a place from accounts that timed out ten minutes earlier, and the old test that an old failure stops mattering now waits three hours.
- A scaled-down run of the real pool (40 and 80 accounts keeping slow jobs going; children busy 1.2 s, wait 3 s; ten times faster than real) shows what the rule does: with 40 accounts, strangers and a known caller got 25 of 40 through in the first half and 32 of 32 in the second; with 80 accounts, none in the first half (the accepted cold start: no account has run yet, so none has any cost) and 21 of 36 and 21 of 39 in the second.
- **F7 (`make test` failed):** a test's attacker did only 700 ms of work, all of it inside the 1.5 s allowance for a fresh child, so it cost nothing and tied with the newcomer. The test's attackers now work 2.2 s. The allowance stays a fixed 1.5 s; the verifier noted that on a slow host a child may take longer to start than that, which would charge a caller a fraction of a second (not checked on Linux).

## M2 twentieth verification: fixes

The twentieth verification confirmed F6 (the flood lockout) and F7 (`make test`) are fixed and found nothing regressed. After every attacker account had run once, a victim and a stranger got through almost every time (for example 41 of 42 and 30 of 30 in a 1,500-second flood of 160 accounts, where attempt 19 had 0 of 284), and the app suite passed four times in a row. It failed on one thing.

- **F8: an account refused because the machine was busy ranked behind every stranger for about an hour.** The parser's own 5-second limit was measured on the wall clock, so with the host busy a normal spec (1.9 to 3.3 s of work) was refused as "took too long", and the refusal was charged as a full failure, which now fades over ten minutes. **The parser's limit is now on CPU time** (`process.cpuUsage()` of the import child, checked every 64 loop turns), so load on the machine cannot trip it: only a spec that really needs that much work is refused, and charging its sender for that is right. The pool's own wall-clock timeout (12 s) stays, as it protects the app from a child that never finishes. A test makes the wall clock jump ten seconds per reading while a small spec is parsed and checks it is accepted. The worker bundle was regenerated.
- Noted, and the rule working as designed: a heavy honest user (a valid spec using about 3 seconds of worker time per import) does poorly after a flood's cold start (10 of 115 against a stranger's 30 of 30), because its own worker time is charged and fades over 30 seconds. A caller whose imports cost more than a newcomer's ranks behind it. This is the "no worse than a stranger only for what you did not cause" rule, not a defect.
- Noted, not checked: the free 1.5 seconds for a fresh child may be too short on a slow host (Linux was not run in any M2 round); and a few `Connection reset by peer` errors under an 80-thread hammer were not investigated.

## M2 twenty-first verification: fixes

The twenty-first verification (narrow: the F8 fix and regressions) passed everything but one thing: the CPU-time limit is not load-proof. On this machine (an Apple chip with two kinds of cores) the same parse used more CPU time when every core was busy (a 20,000-anchor spec: 3.3-4.1 s alone, 4.4-5.6 s of CPU with 8-15 busy loops on 15 cores), so a spec near the limit was still refused under heavy load, and the earlier comment that load "cannot trip it" was too strong.

- **What cannot be fixed, and is said so:** a machine with every core busy slows all work; a limit measured in time (wall or CPU) will refuse some valid, large specs there. The comments now say so.
- **What was fixed is the consequence for the sender.** A refusal by the parser's limit now costs the sender only a light charge (weight 0.15, a third of what a timeout or crash costs per unit), and the pool ignores any cost below 1 (`MIN_COST`) when ranking callers or choosing who loses a place. So **one such refusal changes nothing for an account**: it ranks like a newcomer immediately. Three or more in a short time add up above the ignore level and rank the account behind newcomers, which is what a sender who keeps sending costly specs should get. A timeout or crash (cost 5) is far above the level, as before, and so are a caller's long jobs.
- A re-run of the scaled flood simulation (40 and 80 accounts keeping slow jobs going) shows the same shape as before the change: with 40 accounts a stranger and a known caller got 21 of 56 in the first half and 27 of 27 in the second; with 80 accounts a cold start and then 25 of 43 and 26 of 43.
- Two observations from this round, not counted as defects: the parser's limit is overshot by about half (the 30,000-anchor spec is refused at about 7.5 s of CPU, because the YAML read has no check and the pool's 12-second timeout still catches anything bigger); and functions typed with a type alias (`NumberOrString`) are skipped with a listed reason (resolving aliases is a product decision).

## M5 verification (attempt 1: PASS) and the gateway hardening that followed

The independent verifier passed M5-D1 to M5-D5 on PGlite and on real Postgres 16.4 (D3: 46 bad-key variants on each database, all the same 401 and nothing reached the upstream; D4: 120 clients for 45 seconds with a rollback every 100 ms, 9,669 calls, 0 failed, 0 version mismatches; 12 simultaneous publishes got unique, contiguous versions; D5: same secret and tool names in two workspaces each used their own; a leak search of 6,515 files in 7 encodings found nothing). It reported five defects, none breaking a Done-when item; the first three were fixed:

- **F1 the gateway had no read, write or idle timeouts**: a wrong-key request whose body never ended stayed open for 180 seconds and more, and 2,000 idle keep-alive connections were held. Now: the whole request must arrive within 30 seconds, an answer must be written within 100 seconds, an idle connection closes after 60 seconds.
- **F2 one request could be thousands of parallel tool calls**: the SDK accepts JSON-RPC batches (removed from MCP in 2025-06-18) and ran every item at once (one 909 KB request caused 4,785 parallel upstream calls). The gateway now refuses a batch with 400 before the SDK sees it, and so one request is one message.
- **F3 behind a proxy on the same host every request got 403**: the SDK's DNS-rebinding check refuses a public `Host` on a loopback listener. It is switched off in the gateway, which always needs an access key (a rebinding page cannot supply one) and is meant to run behind a proxy.
- F4 (the internal routes answer a JSON 404 when no token is configured, a missing route answers an HTML 404, so the difference shows they exist) is left: they refuse everything anyway. F5 (the regression test for the Python argument check passed without the fix) is fixed: the test now also asserts that the sandbox never saw the call. Not done: unpublishing a server (rollback and key revocation are the available controls).
- Noted by the verifier, outside M5: a relative server URL in the live petstore3 spec and a self-import by absolute name in humanize were handled badly by the M2 importers.

## Second round after the independent verifications of M1, M4 and M6 (branch `mvp`)

M1 attempt 2, M4 attempt 3 and M6 attempt 2 each fixed their first round and each found one thing the fixes had not covered or had introduced.

### M1 (verification M1-2)

- **F1 the credential-in-URL rule was a text pattern and missed encoded names (`api%5Fkey`), other names (`client_secret`, `x-api-key`, `private_token`, `access_key`, `X-Amz-Signature`, `subscription-key`) and a literal glued to a placeholder (`{q}LITERAL`).** A list of spellings can never be complete, so the rule is now structural: the URL is parsed (names are decoded), and any query parameter whose name contains key, token, secret, pass, pwd, auth, credential, signature, session, bearer or jwt (or is `sig`) must have an empty value or exactly one `{placeholder}`. The same rule runs when a tool is called (tools stored before the rule existed are refused with `invalid_url`) and when a server is published (a tool with a credential in its URL blocks the publish and names the tool). Ordinary parameters (`format=json`, `page=2`) are fine; a name that merely contains one of the words (for example `sort_key`) is refused too, and is made an input instead.
- **F3/F4 a bad vault key or missing signing secret was logged but the process kept running and answered every API call with a 500.** The app now checks both when it starts (Next's `instrumentation.ts`) and exits with a clear message. The vault key must be canonical base64 of exactly 32 bytes: junk characters on the end are refused.
- **N1** a workspace name of 92 to 100 characters gave a 500 because its slug (the name plus 9 characters) went over the new 100-character limit: slugs may be 128 characters, names stay at 100. **N2** the 413 for the sign-in endpoints now says 64 KB. **N3** a NUL character sent through the auth endpoints is a clean 400 (checked anywhere in the body). **N4** deleting a secret while a tool that uses it is being saved (on real Postgres, 8 of 15 rounds left the tool pointing at nothing): saving a tool takes a shared lock on the secret row for the rest of its transaction, and deleting takes an exclusive lock and then checks for users, so the two can no longer both go ahead.
- Not changed: the plain-text 500 for ids that are not valid UTF-8 (`%C0%AE`) comes from the framework before any code of ours runs.

### M4 (verification M4-3)

- **F1 (critical) a root sandbox worker still gave a tool real root.** The previous fix only changed how the user looked from inside the box. Inside, the user was mapped to the real root, so the kernel let the tool write kernel settings (`kernel.core_pattern` can make the kernel run a program as real root outside every namespace). **The worker now refuses to run tool code when it is root** (`SandboxUnavailableError`, with the way to start it as an ordinary user), and `/proc/sys` is bind-mounted read-only inside the box as a second layer. The Linux test script now installs as root and runs the tests as an ordinary user (uid 10001), the way a deployment has to; a test checks that a root worker is refused, and one that the tool cannot write the same value back to `core_pattern`, `modprobe` or `hostname`. 65 Linux tests pass.
- The verifier changed `kernel.core_pattern` and `kernel.modprobe` in the shared Docker VM while probing, and put them back; if a Docker VM shows odd crash handling, restarting Docker resets them.
- Not changed: other spellings of a credential (base64 after a different prefix such as `X-Api-Key: `, lowercase `bearer`, hex, base64 of JSON, double base64) can still reach the trace, the database and the model if an upstream echoes them in those forms; the list of spellings cannot be complete (both real models pointed them out unprompted). A worker that cannot create user namespaces reports itself healthy and fails each call as the tool's own error, never running code unconfined. A page whose own request dropped during a long chat cannot reload the stored chat. There is no seccomp filter inside the box (`io_uring` works; nothing escaped). Zombie `bwrap` processes in the throw-away test container are fixed by `docker run --init`, which the script now uses.

### M6 (verification M6-2)

- **F10 the "files the tools use" rule missed relative imports** (`from .helper import x`, `from . import helper`), `import os; import helper`, `if True: import helper`, a backslash continuation and `importlib.import_module("helper")`, so an export left out a file its tool needed, a finding in such a helper was not scored, and a changed helper was accepted while a tool used it. Understanding every import form needs a Python parser, and a miss ships an export that cannot run, so the rule is now deliberately generous: a file is used when its module name appears as a word anywhere in a used file, followed all the way down, and the `__init__.py` of every folder a used file is in is always included. A file nobody mentions (left over from a removed tool) is still not scored, not exported and replaceable. The cost is that a word in a comment keeps a file in; that errs on the side of shipping too much.
- **F11** the input-validation fix text no longer suggests `format` (it does not count). Documentation corrected: the "used files" sentence, and the Resources Security items are listed once, as not applicable.
- Not changed: at the 20,000-tool server limit the findings sum to 26 for 25 points lost (rounding); a Python child started in its own session outlives a call in an export (part of "not confined").

## M1 verified (attempt 3), and what it left

The third independent verification passed M1-D1 to M1-D3 (M1-D4, CI and a staging deployment, is deferred by the owner and not done), on PGlite and on real Postgres 16.4, with a click-through in a browser: the credential-in-URL rule now refuses encoded, double-encoded, upper-case, glued-placeholder and repeated-name forms on every path (create, update, copy, revert, import, call, publish); a missing, short, junk-suffixed, base64url or wrong vault key, a missing signing secret and an unreachable database each stop the process at start with a clear message; and 130 rounds of a secret delete racing a tool save left no tool pointing at a deleted secret. Its remaining findings and what was done:

- **Fixed:** a base URL ending in `?` joined with a path starting `&api_key=` (the check read the parts separately, the call joins them); a placeholder in a parameter *name* (`?{n}=SECRET`); a NUL character in a REST body now gives 400 (it gave a 500 for workspaces).
- **Not fixed, said plainly:** the rule is a word list on parameter names, so a name outside the list (`ak`, `api_sig`, `sign`, `code`) and a secret in the path itself (webhook and bot URLs) are accepted; no list can be complete, and these are accidental-paste cases that the security score's credential check (patterns for known token shapes) partly catches. Restoring a version stored before the rule is not re-checked (the tool still cannot be called or published). A whitespace-only `BETTER_AUTH_SECRET` is accepted. Names of 51 to 100 emoji are refused with a 500 by REST and as "too long" by the dashboard (characters are counted differently in two places). A NUL in a GET query string to one auth-library endpoint is a 500. The unreachable-database message does not say the database could not be reached. `next dev` prints a harmless warning about `process.exit`.

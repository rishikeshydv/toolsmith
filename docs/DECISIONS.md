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

## M2 fourth verification: fixes

- **App freeze**: the YAML library's duplicate-key check was quadratic, so it is switched off and replaced by a linear check that keeps the same error and place. The `$ref` expansion also has a total budget across a whole import (5 million schema nodes), so many operations sharing a big schema cannot add up to minutes; going over it refuses the spec with a clear 400. A 5 MB spec with 80,000 schemas went from 50 s to 1.3 s.
- **Python 502s**: description text is trimmed with the same character set as JavaScript (U+FEFF was the gap); type-hint depth is capped (60 levels, counting through quoted forward references) and the unstorable-character search no longer recurses; repo files whose names are not valid text are left out with a note.
- **Schema meaning**: `nullable` next to `allOf`/`oneOf`/`enum`/no type becomes `anyOf` with `null` (type arrays get `null` added); a `required` or `properties` next to a `$ref` is joined with the target's; `default`, `example`, `enum`, `const` literals are never treated as schemas, so a `$ref` key inside them stays as written; a `$ref` to a named anchor skips the operation with a reason instead of refusing the spec.
- Kept as it was: an importer reply with any definition the app cannot accept is still treated as an importer fault (502), since the importer is not trusted. Left open (minor): `__all__` inside `try:` is ignored without a warning, negative `Literal` numbers are skipped, a numeric `operationId` is ignored.

## M2 fifth verification: fixes

- **A time limit for the whole class of "one upload freezes the app".** Spec processing runs on the app's only thread, so every loop that touches user data now calls a cooperative deadline check (5 s per spec); going over gives `400 the spec took too long to process`. This bounds any quadratic spot not yet found. It is a limit on blocking, not a promise of speed, so a worker thread remains the stronger design for later.
- Specific freezes fixed: renaming repeated operation names no longer restarts counting at `_2` each time (a counter per name); each distinct `$ref` text is looked up once and named by a small number, and path labels are cut short, so very long reference names cost nothing extra.
- **Size, not only node count:** expanding `$ref`s now also charges the text produced (2 million characters per operation, 64 million per import). A small spec that fans out to gigabytes skips the operation (or refuses the import) instead of a 500 or a tool list that can never be read again.
- **OpenAPI 3.1 siblings of a `$ref`:** keywords other than annotations (`description`, `title`, `example`, `default`, ...) are now joined with the target as `allOf: [target, siblings]`, so both apply. 3.0 keeps the older merge (siblings win, `required` joined), because 3.0 formally ignores siblings.
- **YAML:** any parser warning (unresolved or unsupported tags such as `!!omap`, `!!set`, `!!binary`) refuses the spec, dates, sets, maps and binary values are refused, and duplicate keys are compared by their string form (so `1` and `'1'` clash).
- **Request bodies** are read as a stream and refused over 10 MB (413) even without a Content-Length header.
- Not done: parameter `style`/`explode` are not kept in `source` (matters when queries with arrays are sent in M4), and `__all__` built in unreadable ways still falls back without a warning.

## M2 sixth verification: fixes (three of them repaired my own earlier fixes)

- **Path placeholders** were checked with a scan per placeholder (quadratic) outside the deadline: now a set, a deadline check in the loop, and a path with more than 1,000 `{variables}` skips the operation.
- **Data values are charged to the size budget.** `default`, `example`, `enum` and `const` were copied by reference without cost, so a fan-out still multiplied a 1 MB literal. They are now measured once per object and charged on every copy. Each finished tool is also limited to 512 KB, and an import to 5,000 operations (the largest real specs tried have about 1,300), which also bounds the database save.
- **`!!float 100`, `!!int`, `!!str`** are standard tags the YAML library only warns about; they now read as the plain number or string (as PyYAML does) instead of refusing the spec (Vimeo's real spec uses one). Other tag warnings still refuse it.
- **3.1 siblings:** a `summary` next to a `$ref` is an annotation; parameters and request bodies (which are not schemas) take their reference siblings as plain replacements instead of an `allOf` wrapping (which had hidden `name` and `content`); `unevaluatedProperties`/`unevaluatedItems` stay beside the `allOf`; a `true` target keeps its siblings and a `false` target stays `false`.
- **`pattern` inside data:** only schema positions are checked as regular expressions (not `default`, `example`, `enum`, `const`, `x-` extensions), so `example: {pattern: "*.txt"}` no longer refuses an operation, and the Python importer's `{"pattern": ...}` default no longer makes the app call the importer faulty.
- **YAML keys:** `null` and `''` count as the same key.
- Open: the deadline is still cooperative (a worker is the stronger design); with the in-process development database a large save can still hold the app (production uses Postgres, where it does not).

## M2 seventh verification: fixes (two repaired my own earlier fixes)

- **The size count crashed on a long array** (`stack.push(...array)` overflows the call stack past about 120,000 items); it now loops, and counts numbers as 4 characters.
- **The per-tool limit is 1 MB, not 512 KB**: Kubernetes core's Pod body is 559 KB expanded, mostly descriptions, and real specs must not lose operations to a limit chosen against small ones. The per-operation text budget (2 million characters) and the per-import budget (64 million) still bound the work.
- **Anything copied into every tool is now bounded**: the server URL is worked out once per server object, limited to 2,048 characters (variables defaults too); a longer one leaves the tool without a base URL instead of copying it 5,000 times.
- **Messages are cut**: any reference or text put into a skip reason or warning is shortened (120 characters in messages, 300 in the final report), so repeating one long `$ref` in every operation cannot make a response too big to send after the import has already been saved.
- **The deadline reads the clock every 16 checks** instead of every 256 (the 4.9 MB server-URL case made one check per operation and never fired).
- **`nullable` applies only in OpenAPI 3.0** (later versions ignore it; the old code turned it into a null type in 3.1 too). A sibling `unevaluated*` next to a `$ref` no longer replaces the target's own.
- **Patterns** that compile without the `u` flag (for example `\:`, valid only without it) are accepted, so DigitalOcean's tag operations are kept.
- Not done (minor, recorded): `!!bool yes`, `!!int 017`, `1_000` and similar tagged-scalar readings differ from PyYAML; a `$id` that scopes an inner `$ref` is refused.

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

## Process pool: scheduling by recent failures, and a start allowance

- **Callers whose jobs keep failing are served last.** Each timeout or crash a caller's job causes adds a penalty that fades by half every minute. The pool serves the waiting caller with the lowest penalty first (ties keep their turn order), and when the queue is full a caller with a clean record takes the place of the newest waiting job of the most penalised caller (that job is refused as busy). This is what keeps ordinary tools working while accounts flood the pool with deliberately slow work: the flood punishes itself. Two tests cover the order and the eviction.
- **A freshly started child gets 2 seconds more for its first job**, because the job's clock used to run while the process was still starting, which could fail a trivial job on a loaded machine.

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

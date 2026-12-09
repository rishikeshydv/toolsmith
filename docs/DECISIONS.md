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

## OD-3, OD-4, OD-5 (decided by the owner, 2026-12-09)

- **OD-3: Try Chat supports two Claude models (Sonnet 5.5 and Haiku 5.5)** — one provider and one API key keeps M4 simple; it does not prove cross-vendor behaviour, which is a known limit of the MVP.
- **OD-4: Reference MCP clients are the official MCP SDK client (driven by a script) and MCP Inspector** — both are neutral, free and scriptable for a verifier.
- **OD-5: Pin the latest stable MCP spec revision the official Go SDK supports, served over Streamable HTTP** — the revision is looked up and recorded when M5 starts, so it is a fact, not a guess.

## Blanket approval to MVP (2026-12-09)

- The owner approved building M3 through GATE-MVP, including the plan's independent verifier runs, without per-step confirmation. Things the plan reserves for a human and that I cannot create myself (AWS staging, an Anthropic API key for Try Chat, a first CI run on the right GitHub account) stay open and are reported rather than faked.

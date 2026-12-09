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

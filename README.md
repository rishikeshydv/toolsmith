# Toolsmith

Build MCP servers faster, then scale with them: import an OpenAPI spec or Python files, shape tools visually, test them with a real model, and publish a live MCP endpoint or export a Node.js project.

The build plan is [MILESTONES.md](MILESTONES.md). Technical decisions are in [docs/DECISIONS.md](docs/DECISIONS.md).

## Layout

| Folder | What it is | Stack |
| --- | --- | --- |
| `app/` | Builder UI and backend API | TypeScript (Next.js + tRPC from M1) |
| `gateway/` | Shared multi-tenant MCP gateway | Go |
| `importer-python/` | Turns Python files into tool definitions | Python 3.11+, `ast` |
| `sandbox/` | Isolated worker that runs Python tools | Python 3.11+, gVisor |

## Requirements

Node 20+, [pnpm](https://pnpm.io), Go 1.24+, [uv](https://docs.astral.sh/uv/), and `make`.

## Commands

Run from the repository root:

```bash
make install   # install dependencies for every service
make test      # run every service's tests
make lint      # lint and type-check every service
make format    # auto-format every service
make dev       # start the gateway (:8080) and the app; Ctrl-C stops both
```

## Checks for M0

```bash
scripts/test_M0_D1_decisions_recorded.sh   # OD-1 and OD-2 are recorded with reasons
scripts/test_M0_D2_fresh_clone.sh          # a fresh clone runs install, test and dev
```

The second script clones the last **commit** (not uncommitted changes), so commit before running it.

## The app (M1)

`make dev` serves the app at <http://localhost:3000>. Sign up, create a workspace, create a server, and add tools.

With no `DATABASE_URL`, the app keeps data in memory using PGlite (a Postgres engine inside the process), so it starts empty on every restart. Set `PGLITE_DIR=./.data` to keep it on disk.

| Variable | Default | Purpose |
| --- | --- | --- |
| `DATABASE_URL` | unset (PGlite) | Postgres connection string for staging and production |
| `BETTER_AUTH_URL` | `http://localhost:3000` | The app's public URL; sign-in rejects requests from any other origin |
| `BETTER_AUTH_SECRET` | dev-only value | Signs sessions. **Must be set in staging and production** |
| `PGLITE_DIR` | unset (memory) | Folder for PGlite's data |

### REST API

Sign up and sign in with `POST /api/auth/sign-up/email` and `POST /api/auth/sign-in/email` (JSON body, plus an `Origin` header matching `BETTER_AUTH_URL`). The session cookie authenticates the calls below. Errors look like `{"error": {"code", "message", "issues": [{"path", "message"}]}}`.

| Call | What it does |
| --- | --- |
| `GET/POST /api/v1/workspaces` | List or create workspaces |
| `GET/POST /api/v1/workspaces/{id}/servers` | List or create servers |
| `GET /api/v1/servers/{id}` | Read a server |
| `GET/POST /api/v1/servers/{id}/tools` | List or create tools |
| `GET/PUT /api/v1/tools/{id}` | Read (`?version=n` for an old one) or update a tool; each update is a new version |
| `GET /api/v1/tools/{id}/versions` | Full history, newest first |

A tool definition has `name`, `description`, `inputSchema` (JSON Schema with `"type": "object"`), `executionType` (`rest` or `python`) and `authRef` (`null` or a vault reference like `secret:my-key`).

### Checks for M1

```bash
make test                                  # includes the M1 service tests
scripts/test_M1_api_walkthrough.sh         # real HTTP against a running app (start `make dev` first)
```

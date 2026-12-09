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

# Instructions for coding agents

These are the same rules a human contributor follows. [CONTRIBUTING.md](CONTRIBUTING.md) is the source: if this file and CONTRIBUTING.md ever disagree, CONTRIBUTING.md wins, and this file should be fixed.

## What this repository is

Toolsmith turns OpenAPI specs, Python functions and MCP servers into tools for AI agents. It is a monorepo of four services:

| Folder | What it is | Stack |
| --- | --- | --- |
| `app/` | Builder UI, REST API and tool execution | TypeScript: Next.js, tRPC, Drizzle, Better Auth |
| `gateway/` | Shared MCP gateway for published servers | Go |
| `importer-python/` | Reads Python files into tool definitions | Python 3.11+, FastAPI |
| `sandbox/` | Runs Python tools in isolation | Python 3.11+, FastAPI |

Read [CONTEXT.md](CONTEXT.md) for the terms (tool, server, import, refresh and the rest) and use them exactly. Design decisions are in [docs/DECISIONS.md](docs/DECISIONS.md) and [docs/adr/](docs/adr). Each folder has its own README with its commands and environment variables.

## Commands

Run from the repository root.

```bash
make install    # dependencies for every service
make dev        # app :3000, gateway :8080, importer :8081, sandbox :8082
make lint       # go vet, ESLint, Prettier check, tsc, ruff, mypy (strict)
make test       # every service's tests
make format     # auto-format every service
pnpm --dir app build   # production build of the app (CI runs it)
```

Run these before you finish, and fix what they report. Run one service on its own with `pnpm --dir app test`, `go -C gateway test ./...`, `uv --directory importer-python run pytest` or `SANDBOX_ALLOW_DEV_MACOS=1 uv --directory sandbox run pytest`.

## Conventions

- **Branch:** work on a branch, never directly on `main`. Pull requests target `main`.
- **Commits:** a short summary line; milestone work is prefixed with its ticket (`M8-T9: ...`). Commits carry only the author's own git identity: no `Co-Authored-By` and no tool-attribution lines.
- **Python:** follows the Google Python Style Guide as ruff enforces it (Google-style docstrings, one import per line, 80 columns) with mypy in strict mode. Behaviour of the importer and the sandbox is pinned by many hostile-input tests; do not weaken a limit or a check to make a test pass.
- **TypeScript and Go:** formatting comes from Prettier and `gofmt` (`make format`).
- **Tests:** add or update tests with the change. Test names read as sentences, for example `test_M8_T9_text_that_holds_a_credential_is_never_sent`.
- **Docs:** update `README.md`, `docs/guide.md` or the package README when behaviour changes.

## Do not

- **Do not edit generated files by hand.** `app/src/server/export/template-source.ts` and `app/src/server/importers/openapi-worker-source.ts` are generated. Regenerate them from `app/` with `node scripts/build-export-template.mjs` and `node scripts/build-import-worker.mjs` (both take `--check`). Running them from the repository root gives a false "out of date".
- **Do not edit an existing database migration** in `app/drizzle/`. Migrations are append-only: add a new one.
- **Do not commit secrets.** `.env` and `app/.env` hold real keys and are git-ignored. Never print, log or commit a key, a token or a vault master key.
- **Do not mark a milestone as verified.** Statuses in [MILESTONES.md](MILESTONES.md) change only after an independent verification, whose report goes in [docs/verification/](docs/verification). The author of a change does not certify it.
- **Do not push to `main`, force-push, or merge pull requests.** The maintainer does that.
- **Do not add a mode that runs Python tools without the sandbox.** A machine that cannot confine code refuses to run it, on purpose.

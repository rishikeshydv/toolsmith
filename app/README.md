# app

The Toolsmith web app: Next.js 16 (App Router), tRPC, Drizzle ORM and Better Auth (email and password, with organizations as workspaces). It holds the UI, the API, the database, and the logic for importing, running, publishing and exporting tools. For what users can do with it, see [../docs/guide.md](../docs/guide.md).

## How it fits

- Serves the UI and API on port 3000.
- Calls the importer ([../importer-python/README.md](../importer-python/README.md), default `http://localhost:8081`) to read Python files, and the sandbox ([../sandbox/README.md](../sandbox/README.md), default `http://localhost:8082`) to run Python tools.
- Is called by the gateway ([../gateway/README.md](../gateway/README.md)) on `/api/internal/gateway/*`, authenticated with `GATEWAY_TOKEN`. The gateway serves published MCP servers to outside clients.
- Calls the Anthropic API (Try Chat, suggestions) when `ANTHROPIC_API_KEY` is set.

## Requirements

- Node >=20.9.0 (the Next.js engine; CI uses 24)
- pnpm, through corepack (the version is pinned in `packageManager` in `package.json`)

## Run

```
corepack enable
pnpm --dir app install
pnpm --dir app dev
```

Open http://localhost:3000. With no `DATABASE_URL` the app runs PGlite (Postgres compiled to run in-process), in memory unless `PGLITE_DIR` is set, so no Docker is needed. To run the whole stack (gateway, importer, sandbox, app), use `make dev` from the repo root.

Other scripts: `pnpm --dir app build`, `pnpm --dir app start` (runs the standalone build; run `build` first), `pnpm --dir app db:generate`.

## Test and lint

```
pnpm --dir app test
pnpm --dir app lint
pnpm --dir app typecheck
pnpm --dir app format
```

Tests are vitest files in `tests/` (shared helpers in `tests/helpers*.ts`, fixtures in `tests/fixtures/`); `m7-real-model.test.ts` is skipped unless `M7_REAL_MODEL=1` and `ANTHROPIC_API_KEY` are set; in the last run (`pnpm --dir app test`) 638 tests passed and 1 was skipped.

## Database and migrations

The schema is `src/server/db/schema.ts`. Migrations are SQL files in `drizzle/` (currently `0000` to `0008`), applied automatically when the app starts. They are append-only: never edit or reorder an existing one. After changing the schema, run `pnpm --dir app db:generate` to add a new file.

## Generated files

Two source files are generated and checked in. Do not edit them by hand. Run the scripts from inside `app/` (from another folder `--check` reports false mismatches):

- `src/server/export/template-source.ts` holds the exported project's server, the credential scrubber and the Python harness. Regenerate after changing `export-template/*`, `src/server/scrub.ts`, `src/server/needles.ts` or `../sandbox/src/toolsmith_sandbox/harness.py`:
  `node scripts/build-export-template.mjs` (add `--check` to only verify).
- `src/server/importers/openapi-worker-source.ts` is the OpenAPI import worker bundled into one string. Regenerate after changing `src/server/importers`, `src/shared` or `src/server/errors.ts`:
  `node scripts/build-import-worker.mjs` (add `--check` to only verify).

Tests import the generators (`tests/m6-export-score.test.ts`, `tests/m2-isolated.test.ts`) to compare with the checked-in files.

## Environment variables

Read from the process environment; none are required for local development.

| Variable                          | Default                                    | Purpose                                                                                                  |
| --------------------------------- | ------------------------------------------ | -------------------------------------------------------------------------------------------------------- |
| `DATABASE_URL`                    | unset (PGlite)                             | Postgres connection string.                                                                              |
| `PGLITE_DIR`                      | unset (in memory)                          | Folder where PGlite keeps data.                                                                          |
| `BETTER_AUTH_SECRET`              | built-in dev value                         | Session signing secret. Required when `DATABASE_URL` or `PGLITE_DIR` is set (`openssl rand -base64 32`). |
| `BETTER_AUTH_URL`                 | `http://localhost:3000`                    | Public URL of the app; also the allowed origin for same-origin checks.                                   |
| `VAULT_MASTER_KEY`                | random per start, with a warning           | Key for stored secrets: 32 bytes, base64. Required when `DATABASE_URL` or `PGLITE_DIR` is set.           |
| `GATEWAY_TOKEN`                   | unset (internal gateway routes return 404) | Shared secret the gateway sends.                                                                         |
| `GATEWAY_PUBLIC_URL`              | `http://localhost:8080`                    | Base URL shown as the endpoint of published MCP servers.                                                 |
| `SANDBOX_URL` / `SANDBOX_TOKEN`   | `http://localhost:8082` / unset            | Sandbox worker address and shared secret.                                                                |
| `IMPORTER_URL` / `IMPORTER_TOKEN` | `http://localhost:8081` / unset            | Importer address and shared secret.                                                                      |
| `ANTHROPIC_API_KEY`               | unset                                      | Enables Try Chat and suggestions.                                                                        |
| `ALLOW_PRIVATE_UPSTREAMS`         | unset                                      | Set to `1` to let tools call private or local addresses (otherwise blocked).                             |
| `NEXT_DIST_DIR`                   | `.next`                                    | Build folder, so a second dev server can run beside the first.                                           |

The container image is built from `Dockerfile` (build context `app/`); it runs migrations on start and needs `DATABASE_URL`, `BETTER_AUTH_SECRET` and `BETTER_AUTH_URL`.

The exported project's own server (`export-template/server.js`) reads `MCP_AUTH_TOKEN` (required with `--http`), `PORT` (default `3333`, with `--http`), `PYTHON` (default `python3`, the interpreter for Python tools), plus one variable per credential the export lists. TODO(docs): link to the export-bundle documentation once it exists.

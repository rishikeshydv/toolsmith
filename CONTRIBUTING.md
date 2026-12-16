# Contributing to Toolsmith

Thanks for helping. Code, documentation, bug reports and ideas are all welcome. Please follow the [code of conduct](CODE_OF_CONDUCT.md).

## Where to go

- **A question:** open an [issue](https://github.com/rishikeshydv/toolsmith/issues/new) and add the `question` label. GitHub Discussions is off for this repository. <!-- TODO(docs): name a community channel (chat or forum) if one exists. -->
- **A bug:** use the [bug report form](https://github.com/rishikeshydv/toolsmith/issues/new?template=bug_report.yml).
- **A missing feature:** use the [feature request form](https://github.com/rishikeshydv/toolsmith/issues/new?template=feature_request.yml).
- **A documentation problem:** use the [documentation request form](https://github.com/rishikeshydv/toolsmith/issues/new?template=docs_request.yml), or just send a pull request.
- **A security problem:** do not open a public issue. Follow [SECURITY.md](SECURITY.md).

## Big and small changes

A small fix (a typo, a clear bug with an obvious fix, a missing test) can go straight to a pull request.

For anything larger, open an issue first and describe the problem and your proposal. Larger work in this repository is planned before it is built: a plan in [docs/plans/](docs/plans), a spec in [docs/specs/](docs/specs) and a status in [MILESTONES.md](MILESTONES.md). A change that does not fit the decisions in [docs/DECISIONS.md](docs/DECISIONS.md) and [docs/adr/](docs/adr) needs that conversation before code. The terms used in the code and docs (tool, server, import, refresh and the rest) are defined in [CONTEXT.md](CONTEXT.md).

## The stack

- [Next.js](https://nextjs.org), [tRPC](https://trpc.io), [Drizzle](https://orm.drizzle.team) and [Better Auth](https://www.better-auth.com), in TypeScript, for the app (`app/`).
- Go for the gateway (`gateway/`), using the official [MCP Go SDK](https://github.com/modelcontextprotocol/go-sdk).
- Python 3.11+ with [FastAPI](https://fastapi.tiangolo.com) and [uv](https://docs.astral.sh/uv/) for the importer (`importer-python/`) and the sandbox worker (`sandbox/`).
- [Vitest](https://vitest.dev) for the app's tests, `go test` for the gateway, [pytest](https://pytest.org) for the Python services.

## Finding something to work on

- Issues labelled [`good first issue`](https://github.com/rishikeshydv/toolsmith/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22) or [`help wanted`](https://github.com/rishikeshydv/toolsmith/issues?q=is%3Aissue+is%3Aopen+label%3A%22help+wanted%22).
- Documentation: [`documentation`](https://github.com/rishikeshydv/toolsmith/issues?q=is%3Aissue+is%3Aopen+label%3Adocumentation) issues, or anything in the [README](README.md) or [guide](docs/guide.md) that confused you.
- Known gaps and limits are written down in the handoff notes in [docs/handoff/](docs/handoff) (look for what was left open or not tested) and in the reports in [docs/verification/](docs/verification).

## From fork to merged pull request

1. **Fork** the repository on GitHub.
2. **Clone** your fork and its default branch, `main`:
   ```bash
   git clone --branch main git@github.com:<you>/toolsmith.git
   cd toolsmith
   ```
3. **Set up** by following [Development in the README](README.md#development): install the prerequisites, then run `make install`.
4. **Create a branch** from `main` (see [Branch names](#branch-names)):
   ```bash
   git switch -c fix/short-description
   ```
5. **Make your change.** Add or update tests with it. Update the docs if behaviour changes.
6. **Run the checks locally.** These are the same commands CI runs:
   ```bash
   make lint                  # Go vet, ESLint, Prettier check, tsc, ruff and mypy
   make test                  # every service's tests
   pnpm --dir app build       # the production build of the app
   ```
   `make format` fixes formatting for every service.
7. **Commit** (see [Commit messages](#commit-messages)).
8. **Push** your branch to your fork: `git push -u origin fix/short-description`.
9. **Open a pull request** against `main` (see [Pull requests](#pull-requests)).

### If you changed generated files

Two files in `app/src/server/` are generated and checked in. If you change what feeds them, regenerate them from `app/` and commit the result, or a test fails:

```bash
cd app
node scripts/build-export-template.mjs   # app/src/server/export/template-source.ts (the exported server and the sandbox harness)
node scripts/build-import-worker.mjs     # app/src/server/importers/openapi-worker-source.ts
```

Add `--check` to either command to see whether the file is current without rewriting it. Database migrations in `app/drizzle/` are append-only: add a new migration, never edit one that already exists.

## Branch names

There is no enforced rule. Existing branches are lowercase and hyphenated: milestone work is named after the milestone (`m2-import`, `m3-shape`), and other work puts a type before a `/` (`docs/mascot`). For a new branch, something like these is fine:

- `fix/short-description`
- `feat/short-description`
- `docs/short-description`

## Commit messages

No hook or tool enforces a format. Recent history follows this pattern, so please match it:

- A short summary line, no trailing full stop.
- Milestone work is prefixed with the ticket: `M8-T9: draft a REST tool from pasted text as a suggested tool`.
- Other work uses a short type prefix when it helps: `docs: add the Toolsmith mascot to the README`.
- Say why in the body when the summary alone would not tell a reviewer.

Commits carry only your own git identity. Do not add `Co-Authored-By` or tool-attribution lines.

## Pull requests

- **Target branch:** `main`.
- **Title:** the same style as a commit summary.
- **Description:** the [pull request template](.github/pull_request_template.md) asks for the linked issue, what and why, how you tested it, and a checklist.
- **CI:** the [CI workflow](.github/workflows/ci.yml) runs `make install`, `make lint`, `make test` and the app's production build on every pull request. It must pass.
- **Review:** the maintainer reviews. <!-- TODO(docs): state the usual review time, and whether CI is a required check on main (branch protection is not visible from the repository files). -->
- A pull request does not have to be perfect. A rough draft with a clear question is welcome.

## Legal

This repository has no CLA or DCO requirement. It is under the [MIT License](LICENSE) and every file is under the same licence. <!-- TODO(docs): confirm that contributions are accepted under the MIT License (inbound = outbound), and say so here. -->

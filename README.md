<p align="center">
  <img src="docs/assets/mascot.png" alt="Toolsmith mascot: a beaver in a teal apron holding a wrench" width="220">
</p>
<h1 align="center">Toolsmith</h1>
<p align="center">Turn OpenAPI specs, Python functions and existing MCP servers into tools an AI agent can use, test them with a real model, then publish or export them.</p>
<p align="center">
  <a href="https://github.com/rishikeshydv/toolsmith/actions/workflows/ci.yml"><img alt="CI status" src="https://github.com/rishikeshydv/toolsmith/actions/workflows/ci.yml/badge.svg"></a>
  <a href="LICENSE"><img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-blue"></a>
</p>

<!-- TODO(docs): add a screenshot of a server's page (tool list and Try Chat) at docs/assets/server-page.png and show it here with alt text. -->

## What it is

Toolsmith is for people who want an AI agent to use their APIs and code without hand-writing an [MCP](https://modelcontextprotocol.io) server. You bring an OpenAPI spec, a set of typed Python functions, or the address of an MCP server that already runs. Toolsmith turns them into tools, lets you shape and test them, and gives you a live MCP endpoint (or a Node.js project you host yourself).

It also keeps the dull but risky parts in one place: credentials live in an encrypted vault and never reach the agent, Python tools run in a sandbox, and each server gets a security score that says what to fix.

Features:

- **Import** an OpenAPI 3.x spec (one tool per operation), Python files or a public GitHub repository (read with `ast`, never executed), or a running MCP server (Streamable HTTP).
- **Suggested tools:** an optional cheap-model step proposes tools for Python functions the import skipped. Nothing goes live until you accept it.
- **Build and version:** a form-based tool editor, a library of your tools across servers, and a numbered history with revert.
- **Secrets vault:** API keys, bearer tokens and basic credentials, encrypted with AES-256-GCM and scrubbed from every response.
- **Try it and Try Chat:** call a tool by hand, or chat with Claude and see every tool call it makes.
- **Sandboxed Python:** each call runs in a fresh, operating-system-confined process with no network.
- **Publish:** each publish makes an immutable version served at a shared gateway endpoint, protected by access keys, with one-click rollback.
- **Security score:** a 0-100 score from the checks of the [SlowMist MCP Security Checklist](https://github.com/slowmist/MCP-Security-Checklist) that can be tested automatically ([how it is worked out](docs/security-score.md)).
- **Export** a server as a Node.js project that runs on your own machine.

## Quickstart

Toolsmith is not published as a package or hosted service yet; you run it from source. With the [prerequisites](#development) installed:

```bash
make install   # dependencies for every service
make dev       # app on :3000, gateway :8080, importer :8081, sandbox :8082; Ctrl-C stops all
```

Open <http://localhost:3000>, sign up, create a workspace and a server, then choose **Import tools** and paste an OpenAPI spec or upload Python files (for example `fixtures/python/text_utils.py`). By default the data is kept in memory and is gone when you restart; set `PGLITE_DIR=./.data` to keep it on disk.

Try Chat needs an Anthropic API key: copy `.env.example` to `app/.env` and set `ANTHROPIC_API_KEY`.

The [guide](docs/guide.md) walks through every feature: importing, building tools, secrets, the sandbox, Try Chat, publishing, export, suggested tools and MCP upstreams.

## Development

Prerequisites:

- Node 20.9 or newer (the Next.js requirement; CI uses Node 24)
- pnpm 11.22.0, the version `app/package.json` pins. Install it directly, for example `npm install -g pnpm@11.22.0`. `corepack enable` alone is not enough for `make`, which runs `pnpm --dir app ...` from the repository root where there is no `package.json` for corepack to read, so corepack would pick its newest pnpm and pnpm would refuse to run.
- Go 1.25 (what `gateway/go.mod` requires)
- Python 3.11 or newer and [uv](https://docs.astral.sh/uv/)
- `make`
- Optional: Docker, only for `scripts/test_sandbox_linux.sh` (the sandbox's Linux tests)

Architecture: a monorepo of four services. The **app** (Next.js, tRPC, Drizzle, Better Auth) is the builder UI and the API, and it runs every tool call. The **gateway** (Go) serves each published server's MCP endpoint and forwards calls to the app. The **importer** (Python) reads Python files into tool definitions, and the **sandbox** (Python) runs Python tools in isolation.

| Folder | What it is | Port in `make dev` | More |
| --- | --- | --- | --- |
| `app/` | Builder UI, REST API and tool execution | 3000 | [app/README.md](app/README.md) |
| `gateway/` | Shared multi-tenant MCP gateway | 8080 | [gateway/README.md](gateway/README.md) |
| `importer-python/` | Turns Python files into tool definitions | 8081 | [importer-python/README.md](importer-python/README.md) |
| `sandbox/` | Isolated worker that runs Python tools | 8082 | [sandbox/README.md](sandbox/README.md) |

Setup and everyday commands, run from the repository root:

1. Install dependencies for every service: `make install`.
2. Start everything: `make dev`. It sets `SANDBOX_ALLOW_DEV_MACOS=1` for the sandbox and a fixed development `GATEWAY_TOKEN` shared by the gateway and the app.
3. Run the tests for every service: `make test`.
4. Lint and type-check every service: `make lint`.
5. Auto-format every service: `make format`.

The app needs the importer for Python imports, the sandbox for calling Python tools, and the gateway for published endpoints; `make dev` starts all of them together. The sandbox's macOS backend is for development only and refuses to start unless `SANDBOX_ALLOW_DEV_MACOS=1` (see [sandbox/README.md](sandbox/README.md)).

The `scripts/` folder holds real-HTTP walkthroughs for each feature; they are listed in the [guide](docs/guide.md#verification-scripts). CI (`.github/workflows/ci.yml`) runs `make install`, `make lint`, `make test` and a production build of the app on every pull request and every push to `main`.

## Resources

- [Guide](docs/guide.md): every feature, the REST API and the environment variables.
- [CONTEXT.md](CONTEXT.md): the glossary (tool, server, import, refresh and the rest).
- [docs/DECISIONS.md](docs/DECISIONS.md) and [docs/adr/](docs/adr): why things are built the way they are.
- [docs/security-score.md](docs/security-score.md): how the security score is worked out.
- [MILESTONES.md](MILESTONES.md): the build plan and the status of each milestone, with the verification reports in [docs/verification/](docs/verification).
- [Issues](https://github.com/rishikeshydv/toolsmith/issues): bugs, feature requests and documentation requests.

## Contributing

Contributions are welcome. Read [CONTRIBUTING.md](CONTRIBUTING.md) first and follow the [code of conduct](CODE_OF_CONDUCT.md). To report a problem, use the [bug report](https://github.com/rishikeshydv/toolsmith/issues/new?template=bug_report.yml), [feature request](https://github.com/rishikeshydv/toolsmith/issues/new?template=feature_request.yml) or [documentation request](https://github.com/rishikeshydv/toolsmith/issues/new?template=docs_request.yml) form. Security problems go through [SECURITY.md](SECURITY.md), not public issues.

## License

[MIT](LICENSE), copyright 2026 Rishikesh Yadav. The whole repository is under this licence.

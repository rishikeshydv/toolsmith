<p align="center">
  <img src="docs/assets/mascot.png" alt="Toolsmith mascot: a beaver in a teal apron holding a wrench" width="220">
</p>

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

### Importing tools (M2)

On a server's page, use **Import tools**, or call the API. Every import is all-or-nothing: if any part is invalid, nothing is saved. The reply is a report: `created` (name and id), `skipped` (item and reason) and `warnings`.

| Call | Body | Notes |
| --- | --- | --- |
| `POST /api/v1/servers/{id}/imports/openapi` | `{"content": "<spec as JSON or YAML text>"}` | OpenAPI 3.x. One tool per operation (path + method). Swagger 2.0 is refused with a message |
| `POST /api/v1/servers/{id}/imports/python` | `{"files": [{"path": "utils.py", "content": "..."}]}` | Public, typed top-level functions become tools. Code is read with `ast` and never run |
| `POST /api/v1/servers/{id}/imports/python-repo` | `{"url": "https://github.com/owner/repo", "path": "src/"}` | Public GitHub repos only; `path` is an optional folder. Point it at your source folder, otherwise a `tests/` folder becomes tools too |

A Python function becomes a tool when it is a public top-level function (no leading underscore, or listed in `__all__`) and **every parameter has a type hint** that maps to JSON Schema (`int`, `float`, `str`, `bool`, lists, dicts with string keys, `X | None`, `Literal`, dates, paths). Methods, `*args`/`**kwargs`, `Callable` and user-defined classes are skipped (`bytes` is accepted as base64 text), each with its reason in the report. Parameter descriptions come from a Google-style `Args:` section.

An OpenAPI tool's input is its path and query parameters plus the request body under `body`. Header and cookie parameters are not exposed, and upstream authentication is not imported (see M3).

Python parsing runs in a separate service (`importer-python/`, FastAPI on port 8081), which `make dev` starts. It has no user accounts, so keep it reachable only by the app.

| Variable | Default | Purpose |
| --- | --- | --- |
| `IMPORTER_URL` | `http://localhost:8081` | Where the app finds the importer service |
| `IMPORTER_TOKEN` | unset | If set on **both** sides, the importer requires `Authorization: Bearer <token>` |

### Building tools, secrets and auth (M3)

On a server's page you can add a tool with a form (no JSON), edit one, drag tools in from the **Library** (tools on your other servers; they are copied), remove and restore tools, and import. On a tool's page you can edit it (each save is a new version), **revert** to any earlier version (this adds a new version with the old content; history is never rewritten), and **Try it** with real arguments. Tips appear as you type when a tool is likely to be hard for a model to use (placeholder description, untyped inputs, a throwaway name, no base URL); they never block saving.

**Secrets** (the link on the dashboard and server pages) hold the credentials your tools use: API key (in a header or the query string), bearer token, or basic auth. A tool picks one by name; the tool stores only `secret:<name>`. Values are encrypted with AES-256-GCM, are never shown again, and are scrubbed from any upstream response. A secret that a tool uses cannot be deleted, and values must be at least 8 characters. API keys, bearer tokens and basic-auth passwords may use only letters, digits and `. _ ~ + / = : @ ! $ * ( ) -` (usernames the same, without `:`), because those characters survive every encoder unchanged-or-predictably, which is what lets credentials be scrubbed reliably from responses. A basic-auth username shorter than 8 characters is not scrubbed (it would mangle ordinary text).

| Variable | Default | Purpose |
| --- | --- | --- |
| `VAULT_MASTER_KEY` | none (see note) | 32 random bytes, base64: `openssl rand -base64 32`. **Required** whenever data is kept on disk or in Postgres. With the throwaway in-memory dev database a temporary key is made and a warning is printed |
| `ALLOW_PRIVATE_UPSTREAMS` | unset | Set to `1` to let tools call private and loopback addresses. Off by default, so a tool cannot be pointed at internal services or cloud metadata. Only for local development and tests |

| Call | What it does |
| --- | --- |
| `GET/POST /api/v1/workspaces/{id}/secrets` | List (names, types, usage; never values) or create a secret: `{"name": "github", "secret": {"type": "bearer", "token": "..."}}`. Types: `apiKey` (`name`, `in`: `header`/`query`, `value`), `bearer` (`token`), `basic` (`username`, `password`) |
| `PUT/DELETE /api/v1/workspaces/{id}/secrets/{name}` | Replace a value (tools keep pointing at the name) or delete (refused while a tool uses it) |
| `GET /api/v1/workspaces/{id}/tools` | The library: every active tool in the workspace |
| `POST /api/v1/servers/{id}/tools/copy` | `{"fromToolId": "...", "name": "optional"}` copies a library tool onto this server |
| `GET /api/v1/servers/{id}/tools/removed` | Removed tools that can be restored |
| `DELETE /api/v1/tools/{id}` / `POST /api/v1/tools/{id}/restore` | Remove a tool (soft) / bring it back |
| `POST /api/v1/tools/{id}/revert` | `{"version": 1}` adds a new version holding that version's content |
| `POST /api/v1/tools/{id}/call` | `{"arguments": {...}}` runs the tool once and returns `status`, `body`, `requestUrl` (credentials removed) |

Tool responses also carry `warnings` (the same tips the editor shows). A hand-built REST tool has a `source` of kind `rest` (`method`, `path`, `serverUrl`, `parameters`: which inputs go in the path or query, `bodyProperty`, `bodyContentType`). Python tools cannot be called yet; the sandbox comes in M4.

### Python tools, the sandbox and Try Chat (M4)

**Python tools run in a sandbox.** `POST /api/v1/tools/{id}/call` (and the "Try it" panel) now runs a Python tool by sending the server's stored files to the sandbox worker (`sandbox/`, port 8082, started by `make dev`). Each call runs in a fresh process that the operating system confines: no network, no files except Python itself and a private scratch folder (deleted afterwards), no new programs, an empty environment, and limits on time (10 s, max 30 s), CPU, output (64 KB), file size and result size. Tools get the standard library only; third-party packages come with M5. If a machine cannot confine code the worker refuses to run anything; there is no unconfined mode.

| Where | Isolation | Status |
| --- | --- | --- |
| macOS (development only) | `sandbox-exec` with a deny-by-default profile | Tested, including hostile tools. **Refuses to start unless `SANDBOX_ALLOW_DEV_MACOS=1`** (`make dev` sets it), because it cannot stop a tool from reading the command line and environment of other processes run by the same user, secrets included |
| Linux (production) | `bubblewrap` with every namespace unshared, inside gVisor | Written to the same contract, **not yet run on Linux** |

A tool receives its arguments as JSON values, so a parameter typed as a date arrives as text. A tool that raises, times out or returns something that is not JSON shows up as a normal failed result with the error and what it printed.

**Try Chat** (`Try Chat` link on a server page) lets you pick Claude Sonnet 5.5 or Claude Haiku 5.5 and chat with it; the model can call the server's tools. Each call is shown with what the model asked for, the request sent upstream (credentials removed), the response, and for Python the function and what it printed. A chat stays on the model it started with, and takes one message at a time (a second send while one is running gets `409 chat_busy`; this lock is per app process). If a server has more than 128 tools only the first 128 (by name) are offered, and the reply says how many were left out (`toolsOffered`, `toolsOmitted`). The tool loop stops after 8 model calls.

| Variable | Default | Purpose |
| --- | --- | --- |
| `ANTHROPIC_API_KEY` | none | Needed for Try Chat. Without it the chat page says so and the API answers 400 `chat_not_configured` |
| `ANTHROPIC_BASE_URL` | Anthropic's API | Point the app at another server speaking the same API (the stand-in below) |
| `SANDBOX_URL` | `http://localhost:8082` | Where the app finds the sandbox worker |
| `SANDBOX_TOKEN` | unset | If set on **both** sides, the worker requires `Authorization: Bearer <token>`. The worker runs code, so keep it reachable only by the app |

| Call | What it does |
| --- | --- |
| `GET /api/v1/chat/config` | The models offered, and whether an API key is configured |
| `POST /api/v1/servers/{id}/chat` | `{"model": "claude-sonnet-5-5", "message": "...", "runId": "optional"}`. Returns `reply`, `stopReason` and `trace` (one entry per tool call) |
| `GET /api/v1/servers/{id}/chat/{runId}` | A stored chat: the conversation and its full trace |

**Trying Try Chat without an API key:** `node scripts/fake-anthropic.mjs 4020` is a stand-in for the model API. It follows a script in your message, `CALL tool_name {"json":"args"} THEN CALL other_tool {}`, and checks requests the way the real API does. Start the app with `ANTHROPIC_API_KEY=anything ANTHROPIC_BASE_URL=http://127.0.0.1:4020`. It proves the plumbing, not how a real model behaves.

### Checks for M4

```bash
make test                              # includes the sandbox's hostile-tool tests and the chat tests
scripts/test_M4_walkthrough.sh         # starts the app, importer, REAL sandbox worker, a test API and the stand-in model;
                                       # 51 checks over real HTTP, including hostile Python tools and trace-vs-API-log checks
```

### Checks for M3

```bash
make test                              # includes the M3 tests (vault, auth types, leak search, builder, revert)
scripts/test_M3_walkthrough.sh         # starts its own app and test API; 47 checks over real HTTP,
                                       # including a search of the database files on disk for planted secrets
node scripts/test-upstream.mjs 4010    # the test API by itself, if you want to try a tool by hand
```

### Checks for M2

```bash
make test                                  # OpenAPI, Python analyzer, repo fetch and API tests
scripts/test_M2_import_walkthrough.sh      # real HTTP; start `make dev` first; needs curl and jq
REPO_URL=https://github.com/owner/repo scripts/test_M2_import_walkthrough.sh   # also tries a live repo
```

### Checks for M1

```bash
make test                                  # includes the M1 service tests
scripts/test_M1_api_walkthrough.sh         # real HTTP against a running app (start `make dev` first)
```

## Publishing, the security score and export (M5, M6)

- **Publish** a server from its Publish page: each publish makes a numbered, unchangeable version (the newest 20 are kept), and **Make live** on an older version rolls back at once. Create an **access key** (shown once) and point an MCP client at the endpoint shown on the page (`http://localhost:8080/<server id>/mcp` in development) with `Authorization: Bearer <key>`. `gateway/cmd/mcpclient` is a small client for trying it.
- **Python packages** a Python tool needs are listed as exact pins (`name==version`) on the Publish page; they are installed from wheels only.
- **Security score:** every server shows a score with the problems that cost points, each linked to its SlowMist checklist item; how it is worked out is in `docs/security-score.md`, together with the size limits of one server (5,000 files, 20,000 tools, 12 MB of tool definitions, 10 MB of Python files) and the two known differences between live calls and exports.
- **Export** gives a Node.js project of the server's current draft (not the live version): `npm install`, fill in `.env` with the secrets it names, then `npm run start:http` (or `node server.js` for stdio). A project with Python tools needs Python 3.10 or newer (`PYTHON=/path/to/python` if the default is older; `npm run setup:python` installs the pinned packages). The export README inside the zip has the details. The export sends the user agent `toolsmith-export/0.1`, a live call `toolsmith/0.1`.
- `make dev` uses fixed ports (3000 app, 8080 gateway, 8081 importer, 8082 sandbox).

## Suggested tools (M7)

Imports skip Python functions that start with an underscore or have parameters without a usable type. A workspace can turn on **Suggest tools from skipped Python functions** (dashboard checkbox, off by default): after an import is saved, a cheap model (Haiku 5.5, using `ANTHROPIC_API_KEY`) is shown the skipped functions and proposes tools. They appear in the server's tool list marked **Suggested** (with a risk note for private functions), cannot be published until accepted, and stay out of exports, the score and the library. **Accept**, **Reject** or **Accept all** (private-function suggestions are accepted one at a time). Source from a file that looks like it holds a credential is never sent, and a function that was suggested or rejected before is not sent again. `scripts/test_M7_real_model.sh` runs one check against the real model.

## Class inputs and runtime-bound functions (M9)

A Python function whose parameter is a Pydantic model, dataclass, TypedDict, NamedTuple or Enum imports with that class's fields as its inputs, as long as the class is in the files you upload (upload the model file together with the tools, keeping the folder layout; relative imports are followed). A parameter typed with a framework context (`ToolContext` by default; add names with `IMPORTER_INJECTED_TYPES`) is left out of the inputs. A function that cannot run in the sandbox, because it needs that context or imports a file that was not uploaded, is not saved: the import report says why and keeps its schema, and the way to use it is to import the service that runs it as an MCP server. A Pydantic model needs `pydantic` in the server's pinned requirements to run.

### Which imports a tool may use

The importer reads each function's imports and judges them against what the sandbox has: the standard library, the uploaded files, and the packages pinned in the server's requirements (the app sends the server's pins with every Python import; pip names are mapped to import names, so `PyYAML==6.0` makes `import yaml` available, and likewise `scikit-learn` to `sklearn`, `Pillow` to `PIL`, `opencv-python` to `cv2`; `name @ url`, `git+https://...#egg=name` and `-e ...#egg=name` lines are read through their name; a `-r file` include is not followed, and the report says so; the importer reads at most 100 lines of 300 characters and the report names how many were left out). The environment variable `IMPORTER_AVAILABLE_PACKAGES` (comma-separated import names, set where the importer runs, empty by default) adds libraries for every server, for example ones a sandbox image ships.

- **Not saved, reported with its schema ("needs a runtime"):** a function that takes an injected context without a default, imports a file that is not in the upload, or imports a known agent framework the sandbox cannot provide (matched by exact top-level name: `penguiflow`, `langchain`, `langchain_core` and the other `langchain_*` packages the importer lists, `langgraph`, `crewai`, `autogen`, `autogen_core`, `autogen_agentchat`, `llama_index`, `pydantic_ai`, `agents`, `agentiv`; a name that only starts like one, such as `agents_utils`, is an ordinary library) that is not available. The same goes for a package of your own project that is not in the upload (`imports ..., a module of your own project that is not in the upload`), and for a relative import that climbs above the top folder (`attempted relative import beyond top-level package`). `from x import *` is judged like `import x`. The same goes for an import of an uploaded module the sandbox cannot find: it puts only the top of the upload on the import path, so `from pkg.b import g` works for `pkg/b.py` but not for `src/pkg/b.py` (upload the folder that holds `pkg`).
- **Saved with a warning:** any other library that is not available: "imports 'numpy', which must be pinned in the server's requirements to run". Pin it, or the tool fails when called. (Network libraries such as `requests` still cannot reach the network from the sandbox, whatever is pinned.)
- **Saved with a warning, "may fail at run time":** imports the analysis cannot follow (inside a function, under `try` or `if`, `__import__`, `importlib`) of a library that is not available.
- The report line "no missing imports found" lists the saved tools with none of the warnings above. It is what a static look found, not a promise that they run; the sandbox decides. The standard library is judged by the importer's own Python version, not the sandbox's.

## MCP upstreams (M8)

Tools that already live in a running MCP server can be imported: in the import panel choose **MCP server**, give its address (Streamable HTTP, for example `https://host/mcp`), optionally pick a vault credential (bearer, basic or a header API key), press **List tools**, untick any you do not want, and import. Each tool keeps the upstream's name, description and input schema; calls are forwarded to the server (Toolsmith does not run it). A server that only speaks stdio cannot be imported: expose it over HTTP first. **Refresh** (on the server page) compares the server's current tools with the saved ones: new tools arrive as suggested tools, a changed tool waits as an update beside the live one, and a dropped tool is reported and kept; nothing changes until you accept. Publishing is held while anything waits. **Describe an endpoint** drafts a REST tool from a pasted curl example or documentation section (needs the workspace's suggestions switch). `scripts/test_M8_walkthrough.sh` runs the whole thing against Toolsmith's own gateway as the upstream.


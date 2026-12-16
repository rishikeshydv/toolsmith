# sandbox

A FastAPI worker that runs one Python tool call at a time in a fresh, confined process, with limits on CPU, memory, time, files and output. It also builds the read-only folder of pinned dependencies a tool may import. For the user-facing feature, see [../docs/guide.md](../docs/guide.md).

## How it fits

- Listens on port 8082 (set by `--port` in `make dev`).
- Called only by the app ([../app/README.md](../app/README.md), `SANDBOX_URL`) on `POST /v1/run` and `POST /v1/build`; `GET /healthz` is open. Not meant to be reachable by users or the internet.
- Calls nothing in Toolsmith. Python files are analyzed by the [importer](../importer-python/README.md), not here.

## Isolation: what is and is not proven

- **macOS (development only).** The backend uses `sandbox-exec`. It cannot stop a tool from reading other processes' command lines and environments (including secrets) when they run as the same user. The worker therefore refuses to start tool code on macOS unless `SANDBOX_ALLOW_DEV_MACOS=1` is set; use it only on a machine with nothing secret in its environment.
- **Linux (bubblewrap).** The tool runs in its own namespaces as `nobody` with all capabilities dropped and a seccomp filter. It has run on real Linux inside Docker (`scripts/test_sandbox_linux.sh`; see `docs/handoff/M4.md` and the "M4 on Linux" section of `docs/DECISIONS.md`). The worker refuses to run tool code if it is itself root.
- **Not run:** gVisor (`runsc`), the intended production layer around bubblewrap, has never been run (it needs a Linux host). The seccomp filter's x86-64 numbers have not run on a real x86-64 host (`docs/DECISIONS.md`). The full app and Try Chat path ran only on macOS.
- A machine that cannot confine code refuses to run tool code; there is no "unsafe" mode.

## Requirements

Python >=3.11 and [uv](https://docs.astral.sh/uv/). Linux backend: `bwrap` (bubblewrap) on the path.

## Run

```
uv --directory sandbox sync
SANDBOX_ALLOW_DEV_MACOS=1 uv --directory sandbox run uvicorn toolsmith_sandbox.api:create_app --factory --port 8082
```

On Linux, leave out `SANDBOX_ALLOW_DEV_MACOS=1` and start the worker as an ordinary user.

## Test and lint

```
SANDBOX_ALLOW_DEV_MACOS=1 uv --directory sandbox run pytest
uv --directory sandbox run ruff check .
uv --directory sandbox run mypy src
uv --directory sandbox run ruff format .
```

On macOS the last run gave 80 passed, 6 skipped. To run the tests against the Linux backend (needs Docker):

```
scripts/test_sandbox_linux.sh
```

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `SANDBOX_ALLOW_DEV_MACOS` | unset | Must be `1` to use the macOS development backend. |
| `SANDBOX_TOKEN` | empty | If set, `/v1/run` and `/v1/build` need `Authorization: Bearer <token>`. Set the same value as `SANDBOX_TOKEN` on the app. Empty means no authentication. |
| `SANDBOX_DEPS_DIR` | `<system temp dir>/toolsmith-deps` | Where built dependency folders are cached. |

Up to 8 runs may be in flight at once (`MAX_CONCURRENT_RUNS` in `api.py`).

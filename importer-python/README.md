# importer-python

A FastAPI service that reads Python source and turns public functions into Toolsmith tool definitions. It uses `ast` and never runs the code it reads. Type hints and Google-style docstrings become the tool's input schema and descriptions. It can also fetch a public GitHub repository safely and analyze it. For the user-facing feature, see [../docs/guide.md](../docs/guide.md).

## How it fits

- Listens on port 8081 (set by `--port` in `make dev`).
- Called only by the app ([../app/README.md](../app/README.md), `IMPORTER_URL`) on `POST /v1/analyze` (files) and `POST /v1/analyze-repo` (repository). `GET /healthz` is open. Not meant to be reachable by users or the internet.
- Calls nothing in Toolsmith (the repo fetcher reaches GitHub). Python tools are run by the [sandbox](../sandbox/README.md), not here.

## Requirements

Python >=3.11 and [uv](https://docs.astral.sh/uv/).

## Run

```
uv --directory importer-python sync
uv --directory importer-python run uvicorn toolsmith_importer.api:create_app --factory --port 8081
```

## Test and lint

```
uv --directory importer-python run pytest
uv --directory importer-python run ruff check .
uv --directory importer-python run mypy src
uv --directory importer-python run ruff format .
```

Tests are in `tests/`. Style is Google Python style, enforced by ruff (docstring convention `google`, one import per line) and strict mypy.

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `IMPORTER_TOKEN` | empty | If set, every `/v1/*` request must carry `Authorization: Bearer <token>`. Set the same value as `IMPORTER_TOKEN` on the app. Empty means no authentication. |
| `IMPORTER_INJECTED_TYPES` | empty | Comma-separated extra parameter type names the importer treats as injected by the runtime (not tool inputs). `ToolContext` is always included. |
| `IMPORTER_AVAILABLE_PACKAGES` | empty | Comma-separated import names treated as available to every server, in addition to each server's pinned requirements (for example libraries the sandbox image ships). |

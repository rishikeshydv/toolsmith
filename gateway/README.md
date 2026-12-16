# gateway

A small Go service that serves published Toolsmith MCP servers to outside MCP clients over Streamable HTTP (built on the official MCP Go SDK). It holds no data and no tool logic: for each request it asks the app which tools a server has and forwards each tool call back to the app. For the user-facing feature, see [../docs/guide.md](../docs/guide.md).

## How it fits

- Listens on `:8080`.
- Routes: `GET /healthz` and `/{serverId}/mcp` (the endpoint a user gives to their MCP client; the app shows it as `GATEWAY_PUBLIC_URL/<serverId>/mcp`).
- Calls the app ([../app/README.md](../app/README.md)) on `POST /api/internal/gateway/resolve` and `POST /api/internal/gateway/call`, sending `GATEWAY_TOKEN` as a bearer token. The app must be configured with the same `GATEWAY_TOKEN`.
- Is called by MCP clients. The importer and sandbox ([importer-python](../importer-python/README.md), [sandbox](../sandbox/README.md)) are not called by the gateway directly.

## Requirements

Go 1.25 (`go.mod`).

## Run

Needs the app running (see its README). From the repo root:

```
go -C gateway mod download
GATEWAY_TOKEN=dev-gateway-token go -C gateway run .
```

`make dev` starts it this way, with the same token as the app.

## Test and lint

```
go -C gateway test ./...
go -C gateway vet ./...
```

The tests (`gateway_test.go`, `main_test.go`, `cmd/mcpclient/main_test.go`) run in-process and need no other service.

`cmd/mcpclient` is a small reference MCP client for trying an endpoint:

```
go -C gateway run ./cmd/mcpclient -url URL -key KEY list
go -C gateway run ./cmd/mcpclient -url URL -key KEY call TOOL '{"json":"args"}'
```

## Configuration

| Variable | Default | Purpose |
| --- | --- | --- |
| `GATEWAY_TOKEN` | none, required | Shared secret for the app's internal routes. The gateway refuses to start without it. |
| `GATEWAY_ADDR` | `:8080` | Listen address. |
| `APP_URL` | `http://localhost:3000` | Base URL of the app. |

Fixed limits in `config.go`: 1 MB request body, 30 s to read a request, 60 s upstream timeout, 100 s write timeout, 15 s graceful shutdown.

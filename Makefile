.PHONY: install test lint format dev

install:
	pnpm --dir app install
	uv --directory importer-python sync
	uv --directory sandbox sync
	go -C gateway mod download

test:
	go -C gateway test ./...
	pnpm --dir app test
	uv --directory importer-python run pytest
	uv --directory sandbox run pytest

lint:
	go -C gateway vet ./...
	pnpm --dir app lint
	pnpm --dir app typecheck
	uv --directory importer-python run ruff check .
	uv --directory importer-python run mypy src
	uv --directory sandbox run ruff check .
	uv --directory sandbox run mypy src

format:
	gofmt -w gateway
	pnpm --dir app format
	uv --directory importer-python run ruff format .
	uv --directory sandbox run ruff format .

# Starts the gateway (:8080), importer (:8081), sandbox worker (:8082) and app (:3000); Ctrl-C stops all.
# The gateway and the app share GATEWAY_TOKEN (a fixed value here, for development only).
dev:
	trap 'kill 0' INT TERM; \
	GATEWAY_TOKEN=$${GATEWAY_TOKEN:-dev-gateway-token} go -C gateway run . & \
	uv --directory importer-python run uvicorn toolsmith_importer.api:create_app --factory --port 8081 & \
	SANDBOX_ALLOW_DEV_MACOS=1 uv --directory sandbox run uvicorn toolsmith_sandbox.api:create_app --factory --port 8082 & \
	GATEWAY_TOKEN=$${GATEWAY_TOKEN:-dev-gateway-token} pnpm --dir app dev & \
	wait

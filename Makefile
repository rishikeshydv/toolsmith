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

# Starts the gateway (:8080) and the app together; Ctrl-C stops both.
dev:
	trap 'kill 0' INT TERM; \
	go -C gateway run . & \
	pnpm --dir app dev & \
	wait

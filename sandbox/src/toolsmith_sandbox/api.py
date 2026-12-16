"""HTTP interface of the sandbox worker.

Run with:
  uvicorn toolsmith_sandbox.api:create_app --factory --port 8082

This service runs code it is given, so it must only be reachable by the
Toolsmith app, never by users or the internet. Set SANDBOX_TOKEN on both
sides to require a shared secret. It refuses to run anything if the machine
cannot confine the code.
"""

import hmac
import os
import threading
from typing import Annotated
from typing import Any
from typing import TypeAlias

import fastapi
import pydantic
from fastapi import responses

from toolsmith_sandbox import deps as dependencies
from toolsmith_sandbox import isolation
from toolsmith_sandbox import runner

MAX_FILES = 200
MAX_FILE_BYTES = 1024 * 1024
MAX_TOTAL_BYTES = 10 * 1024 * 1024
MAX_ARGUMENT_BYTES = 1024 * 1024
MAX_CONCURRENT_RUNS = 8
_PATH_PATTERN = r'^[A-Za-z0-9_][A-Za-z0-9_./-]*\.py$'
# A pin is at most ~200 characters (see `deps`); the slack allows whitespace
# that `deps.normalize` trims. Longer strings are refused before parsing.
_Pin: TypeAlias = Annotated[str, pydantic.Field(max_length=300)]


class FileIn(pydantic.BaseModel):
    """A source file belonging to the server."""

    path: Annotated[str, pydantic.Field(pattern=_PATH_PATTERN, max_length=300)]
    content: Annotated[str, pydantic.Field(max_length=MAX_FILE_BYTES)]


class RunRequestIn(pydantic.BaseModel):
    """A tool call to run."""

    files: Annotated[
        list[FileIn], pydantic.Field(min_length=1, max_length=MAX_FILES)]
    file: Annotated[str, pydantic.Field(max_length=300)]
    function: Annotated[str, pydantic.Field(max_length=200)]
    arguments: dict[str, Any] = pydantic.Field(default_factory=dict)
    requirements: list[_Pin] = pydantic.Field(
        default_factory=list, max_length=dependencies.MAX_REQUIREMENTS)
    timeout_seconds: Annotated[
        float, pydantic.Field(ge=0.5, le=runner.MAX_TIMEOUT_SECONDS)] = 10.0


class BuildRequestIn(pydantic.BaseModel):
    """Pinned packages to prepare."""

    requirements: Annotated[
        list[_Pin],
        pydantic.Field(
            min_length=1, max_length=dependencies.MAX_REQUIREMENTS)]


def _error(
        status: int, code: str, message: str) -> responses.JSONResponse:
    """Builds the JSON error body every failure response uses."""
    return responses.JSONResponse(
        status_code=status,
        content={'error': {'code': code, 'message': message, 'issues': []}})


def create_app(backend: isolation.Backend | None = None) -> fastapi.FastAPI:
    """Builds the sandbox web application.

    Args:
        backend: Isolation to use; detected for this machine if omitted.

    Returns:
        A FastAPI app with `/healthz` and `/v1/run`.
    """
    app = fastapi.FastAPI(title='Toolsmith sandbox')
    token = os.environ.get('SANDBOX_TOKEN', '')
    slots = threading.BoundedSemaphore(MAX_CONCURRENT_RUNS)

    def require_token(
            authorization: Annotated[str, fastapi.Header()] = '') -> None:
        """Rejects the request unless it carries the shared secret."""
        if token and not hmac.compare_digest(
                authorization, f'Bearer {token}'):
            raise fastapi.HTTPException(status_code=401)

    @app.exception_handler(fastapi.HTTPException)
    async def _http_error(
            request: fastapi.Request,
            e: fastapi.HTTPException) -> responses.JSONResponse:
        """Reports an HTTP error in the sandbox's JSON error shape."""
        del request  # Unused; required by the handler signature.
        return _error(e.status_code, 'http_error', str(e.detail))

    @app.exception_handler(fastapi.exceptions.RequestValidationError)
    async def _bad_request(
            request: fastapi.Request,
            e: fastapi.exceptions.RequestValidationError,
    ) -> responses.JSONResponse:
        """Reports a malformed request, naming the first bad field."""
        del request  # Unused; required by the handler signature.
        first = e.errors()[0] if e.errors() else {}
        where = '.'.join(str(p) for p in first.get('loc', ())[1:])
        return _error(
            400, 'invalid_input',
            f'the request is not valid ({where}: {first.get("msg", "")})')

    @app.get('/healthz')
    def healthz() -> Any:
        """Reports whether this machine can confine tool code."""
        try:
            chosen = isolation.detect() if backend is None else backend
        except isolation.SandboxUnavailableError as e:
            return responses.JSONResponse(
                status_code=503, content={'status': 'unavailable',
                                          'reason': str(e)})
        return {'status': 'ok', 'backend': chosen.name}

    @app.post('/v1/build', dependencies=[fastapi.Depends(require_token)])
    def build(request: BuildRequestIn) -> Any:
        """Prepares the pinned packages (idempotent) and names the folder."""
        try:
            dependencies.ensure(request.requirements)
            return {'depsId': dependencies.deps_id(request.requirements)}
        except dependencies.DependencyError as e:
            return _error(400, 'invalid_requirements', str(e))

    @app.post('/v1/run', dependencies=[fastapi.Depends(require_token)])
    def run_tool(request: RunRequestIn) -> Any:
        """Runs one tool call in the sandbox and returns what happened."""
        total = sum(len(f.content.encode()) for f in request.files)
        if total > MAX_TOTAL_BYTES:
            return _error(
                400, 'too_large', 'the files add up to more than 10 MB')
        paths = [f.path for f in request.files]
        if len(set(paths)) != len(paths):
            return _error(400, 'invalid_input', 'a file path was sent twice')
        if len(repr(request.arguments)) > MAX_ARGUMENT_BYTES:
            return _error(400, 'too_large', 'the arguments are too large')
        # Released in the `finally` below, after the run.
        if not slots.acquire(timeout=2):  # pylint: disable=consider-using-with
            return _error(503, 'busy', 'the sandbox is busy; try again shortly')
        try:
            result = runner.run(
                runner.RunRequest(
                    files={f.path: f.content for f in request.files},
                    file=request.file,
                    function=request.function,
                    arguments=request.arguments,
                    timeout_seconds=request.timeout_seconds,
                    requirements=tuple(request.requirements)),
                backend)
        except runner.InvalidRequestError as e:
            return _error(400, 'invalid_input', str(e))
        except isolation.SandboxUnavailableError as e:
            # Never run unconfined: report the machine as not ready instead.
            return _error(503, 'sandbox_unavailable', str(e))
        finally:
            slots.release()
        return {
            'ok': result.ok,
            'result': result.result,
            'error': result.error,
            'stdout': result.stdout,
            'stderr': result.stderr,
            'truncated': result.truncated,
            'durationMs': result.duration_ms,
            'backend': result.backend,
        }

    return app

"""HTTP interface of the importer service.

Run with:
  uvicorn toolsmith_importer.api:create_app --factory --port 8081

This service reads files it is given and, for repo imports, downloads from
GitHub. It has no user accounts, so it must only be reachable by the Toolsmith
app. Set IMPORTER_TOKEN on both sides to require a shared secret.
"""

import hmac
import os
import posixpath
from typing import Annotated
from typing import Any

import fastapi
import pydantic
from fastapi import responses

from toolsmith_importer import analyzer
from toolsmith_importer import isolated
from toolsmith_importer import repo

MAX_FILES = repo.MAX_FILES
_PATH_PATTERN = r'^[A-Za-z0-9_][A-Za-z0-9_./-]*\.py$'


class FileIn(pydantic.BaseModel):
    """A Python file sent for analysis."""

    path: Annotated[str, pydantic.Field(pattern=_PATH_PATTERN, max_length=300)]
    content: Annotated[str, pydantic.Field(max_length=repo.MAX_FILE_BYTES)]


Requirements = Annotated[
    list[Annotated[str, pydantic.Field(max_length=300)]],
    pydantic.Field(max_length=100)]


class AnalyzeRequest(pydantic.BaseModel):
    """Files to analyze together.

    Attributes:
        files: The Python files.
        requirements: The server's pinned requirements (`numpy==1.26.0`),
          which decide what the tools may import.
    """

    files: Annotated[
        list[FileIn], pydantic.Field(min_length=1, max_length=MAX_FILES)]
    requirements: Requirements = pydantic.Field(default_factory=list)


class AnalyzeRepoRequest(pydantic.BaseModel):
    """A public GitHub repository to analyze."""

    url: Annotated[str, pydantic.Field(max_length=300)]
    path: Annotated[str, pydantic.Field(max_length=300)] = ''
    requirements: Requirements = pydantic.Field(default_factory=list)


def _error(
        status: int, code: str, message: str,
        issues: list[dict[str, str]] | None = None,
) -> responses.JSONResponse:
    """Builds the error body every failing endpoint returns."""
    return responses.JSONResponse(
        status_code=status,
        content={'error': {
            'code': code, 'message': message, 'issues': issues or []}})


def _respond(
        files: list[analyzer.SourceFile],
        requirements: list[str],
        notes: list[str] | None = None,
) -> responses.JSONResponse:
    try:
        outcome = isolated.run(files, requirements)
    except isolated.BusyError:
        return _error(
            503, 'busy', 'too many analyses are running; try again shortly')
    except isolated.TooHeavyError:
        return _error(
            400, 'too_complex',
            'the files take too long or too much memory to analyse; '
            'import them in smaller parts')
    if outcome.kind == 'source_error':
        return _error(
            400, 'invalid_source', outcome.payload['message'],
            [{'path': f'{file}:{line}:{column}', 'message': message}
             for file, line, column, message in outcome.payload['issues']])
    if outcome.kind != 'ok':
        return _error(500, 'internal', 'the analysis failed')
    result = outcome.payload
    return responses.JSONResponse(content={
        'definitions': result['definitions'],
        'skipped': [
            {'item': item, 'reason': reason}
            for item, reason in result['skipped']],
        'warnings': [*result['warnings'], *(notes or [])],
        'candidates': result['candidates'],
        'runtime_bound': result['runtime_bound'],
        'runnable': result['runnable'],
        'files': [{'path': f.path, 'content': f.content} for f in files],
    })


def _check_paths(files: list[FileIn]) -> responses.JSONResponse | None:
    seen: set[str] = set()
    for file in files:
        normal = posixpath.normpath(file.path)
        if normal != file.path or normal.startswith('..') or '/../' in normal:
            return _error(
                400, 'invalid_input', f'unsafe file path: {file.path}',
                [{'path': file.path, 'message': 'use a clean relative path'}])
        if normal in seen:
            return _error(
                400, 'invalid_input', f'file sent twice: {file.path}',
                [{'path': file.path, 'message': 'duplicate path'}])
        seen.add(normal)
    return None


def create_app() -> fastapi.FastAPI:
    """Builds the importer web application.

    Returns:
        A FastAPI app with `/healthz`, `/v1/analyze` and `/v1/analyze-repo`.
    """
    app = fastapi.FastAPI(title='Toolsmith importer')
    token = os.environ.get('IMPORTER_TOKEN', '')

    def require_token(
            authorization: Annotated[str, fastapi.Header()] = '') -> None:
        """Rejects the request with 401 unless the bearer token matches."""
        if token and not hmac.compare_digest(
                authorization, f'Bearer {token}'):
            raise fastapi.HTTPException(status_code=401)

    guarded = [fastapi.Depends(require_token)]

    @app.exception_handler(fastapi.HTTPException)
    async def _http_error(
            _: fastapi.Request,
            e: fastapi.HTTPException) -> responses.JSONResponse:
        return _error(e.status_code, 'http_error', str(e.detail))

    @app.exception_handler(fastapi.exceptions.RequestValidationError)
    async def _bad_request(
            _: fastapi.Request,
            e: fastapi.exceptions.RequestValidationError,
    ) -> responses.JSONResponse:
        issues = [
            {'path': '.'.join(str(p) for p in err['loc'][1:]),
             'message': str(err['msg'])}
            for err in e.errors()]
        return _error(400, 'invalid_input', 'the request is not valid', issues)

    @app.get('/healthz')
    def healthz() -> dict[str, str]:
        """Reports that the service is up."""
        return {'status': 'ok'}

    @app.post('/v1/analyze', dependencies=guarded)
    def analyze_files(request: AnalyzeRequest) -> Any:
        problem = _check_paths(request.files)
        if problem:
            return problem
        total = sum(len(f.content.encode()) for f in request.files)
        if total > repo.MAX_TOTAL_BYTES:
            return _error(
                400, 'too_large',
                'the files add up to more than 10 MB; send fewer files')
        return _respond([
            analyzer.SourceFile(f.path, f.content) for f in request.files],
            request.requirements)

    @app.post('/v1/analyze-repo', dependencies=guarded)
    def analyze_repo(request: AnalyzeRepoRequest) -> Any:
        notes: list[str] = []
        try:
            files = repo.fetch_python_files(request.url, request.path, notes)
        except repo.RepoError as e:
            return _error(400, 'invalid_source', str(e), [
                {'path': request.url, 'message': str(e)}])
        return _respond(files, request.requirements, notes)

    return app

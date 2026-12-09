"""Tests for running the analysis in a limited child process."""

import time

import pytest

from toolsmith_importer import analyzer
from toolsmith_importer import isolated


def test_M2_D3_a_normal_analysis_comes_back_from_the_child() -> None:
    outcome = isolated.run([analyzer.SourceFile(
        'm.py', 'def f(x: int) -> int:\n    return x\n')])
    assert outcome.kind == 'ok'
    assert [d['name'] for d in outcome.payload['definitions']] == ['f']


def test_M2_D3_source_errors_come_back_with_their_place() -> None:
    outcome = isolated.run([analyzer.SourceFile('bad.py', 'def f(:\n')])
    assert outcome.kind == 'source_error'
    assert outcome.payload['issues'][0][0] == 'bad.py'


def test_M2_D3_an_analysis_over_its_cpu_limit_is_stopped_by_the_kernel(
        monkeypatch: pytest.MonkeyPatch) -> None:
    # A file that is slow to parse: very many tiny statements.
    heavy = ';'.join(['x=1'] * 250) + '\n'
    files = [analyzer.SourceFile(f'm{i}.py', heavy * 4000) for i in range(6)]
    monkeypatch.setattr(isolated, 'CPU_SECONDS', 1)
    start = time.monotonic()
    with pytest.raises(isolated.TooHeavyError):
        isolated.run(files)
    assert time.monotonic() - start < 30


def test_M2_D3_the_function_count_ignores_expressions() -> None:
    source = 'x = [' + ','.join(['1'] * 200_000) + ']\n'
    start = time.monotonic()
    analyzer.analyze([analyzer.SourceFile('m.py', source)])
    assert time.monotonic() - start < 5


def test_M2_D3_the_resident_memory_of_a_process_can_be_read() -> None:
    import os
    assert isolated._resident_bytes(os.getpid()) > 1_000_000
    assert isolated._resident_bytes(None) == 0

"""Tests for the fixes after the ninth M2 verification."""

import os
import time

import pytest

from toolsmith_importer import analyzer

# Analysing 52,000 edits of `__all__` takes about half a second on a developer
# machine, so three seconds catches quadratic behaviour. A shared CI runner is
# about six times slower than that, so the limit is looser there (CI sets the
# CI environment variable).
TIME_LIMIT_SECONDS = 3 * (4 if os.environ.get('CI') else 1)


def test_M2_D3_building_all_with_many_appends_is_linear() -> None:
    lines = ['def f(x: int) -> int: ...', '__all__ = []']
    lines += ["__all__.append('f')"] * 52_000
    start = time.monotonic()
    result = analyzer.analyze(
        [analyzer.SourceFile('m.py', '\n'.join(lines) + '\n')])
    assert time.monotonic() - start < TIME_LIMIT_SECONDS
    assert [d['name'] for d in result.definitions] == ['f']


def test_M2_D3_building_all_with_many_augmented_assignments_is_linear() -> None:
    lines = ['def f(x: int) -> int: ...', '__all__ = []']
    lines += ["__all__ += ['f']"] * 52_000
    start = time.monotonic()
    analyzer.analyze([analyzer.SourceFile('m.py', '\n'.join(lines) + '\n')])
    assert time.monotonic() - start < TIME_LIMIT_SECONDS


def test_M2_D3_the_function_cap_counts_every_spelling() -> None:
    limit = analyzer.MAX_FUNCTIONS
    for spelling in ('\x0cdef f{i}(a: int): 0', 'def\x0cf{i}(a: int): 0',
                     'async\x0cdef f{i}(a: int): 0'):
        source = '\n'.join(spelling.format(i=i) for i in range(limit + 1))
        with pytest.raises(analyzer.SourceError) as caught:
            analyzer.analyze(
                [analyzer.SourceFile('big.py', source + '\n')])
        assert 'more than' in str(caught.value) or caught.value.issues

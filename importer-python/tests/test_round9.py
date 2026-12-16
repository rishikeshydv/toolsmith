"""Tests for the fixes after the ninth M2 verification."""

import time

import pytest

from toolsmith_importer import analyzer

SMALL = 13_000
LARGE = 52_000


def _analyze_all_edits(edit: str, count: int) -> tuple[float, list[str]]:
    """Analyzes a file that edits `__all__` `count` times.

    Args:
        edit: The statement to repeat, which adds 'f' to `__all__`.
        count: How many times to repeat it.

    Returns:
        The seconds the analysis took, and the names of the tools found.
    """
    lines = ['def f(x: int) -> int: ...', '__all__ = []']
    lines += [edit] * count
    source = analyzer.SourceFile('m.py', '\n'.join(lines) + '\n')
    start = time.monotonic()
    result = analyzer.analyze([source])
    return (time.monotonic() - start,
            [d['name'] for d in result.definitions])


def _assert_linear(edit: str) -> None:
    """Fails if analysis time grows much faster than the file does.

    The tests used to assert an absolute time (under 3 seconds for 52,000
    edits), which a shared CI runner misses by accident. Comparing two sizes on
    the same machine does not depend on its speed: four times the edits should
    take about four times as long if the work is linear, and about sixteen
    times as long if it is quadratic, so eight times is the line.
    """
    _analyze_all_edits(edit, SMALL)  # Warm up before measuring.
    small_seconds, _ = _analyze_all_edits(edit, SMALL)
    large_seconds, names = _analyze_all_edits(edit, LARGE)
    assert names == ['f']
    assert large_seconds < max(small_seconds, 0.05) * 8


def test_M2_D3_building_all_with_many_appends_is_linear() -> None:
    _assert_linear("__all__.append('f')")


def test_M2_D3_building_all_with_many_augmented_assignments_is_linear() -> None:
    _assert_linear("__all__ += ['f']")


def test_M2_D3_the_function_cap_counts_every_spelling() -> None:
    limit = analyzer.MAX_FUNCTIONS
    for spelling in ('\x0cdef f{i}(a: int): 0', 'def\x0cf{i}(a: int): 0',
                     'async\x0cdef f{i}(a: int): 0'):
        source = '\n'.join(spelling.format(i=i) for i in range(limit + 1))
        with pytest.raises(analyzer.SourceError) as caught:
            analyzer.analyze(
                [analyzer.SourceFile('big.py', source + '\n')])
        assert 'more than' in str(caught.value) or caught.value.issues

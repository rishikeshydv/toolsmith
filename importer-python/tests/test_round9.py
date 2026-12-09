"""Tests for the fixes after the ninth M2 verification."""

import time

from toolsmith_importer import analyzer


def test_M2_D3_building_all_with_many_appends_is_linear() -> None:
    lines = ['def f(x: int) -> int: ...', '__all__ = []']
    lines += ["__all__.append('f')"] * 52_000
    start = time.monotonic()
    result = analyzer.analyze(
        [analyzer.SourceFile('m.py', '\n'.join(lines) + '\n')])
    assert time.monotonic() - start < 3
    assert [d['name'] for d in result.definitions] == ['f']


def test_M2_D3_building_all_with_many_augmented_assignments_is_linear() -> None:
    lines = ['def f(x: int) -> int: ...', '__all__ = []']
    lines += ["__all__ += ['f']"] * 52_000
    start = time.monotonic()
    analyzer.analyze([analyzer.SourceFile('m.py', '\n'.join(lines) + '\n')])
    assert time.monotonic() - start < 3

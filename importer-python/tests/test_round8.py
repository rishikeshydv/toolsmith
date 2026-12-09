"""Tests for the fixes after the eighth M2 verification."""

import time

from toolsmith_importer import docstrings


def test_M2_D3_many_continuation_lines_in_args_are_joined_in_linear_time(
) -> None:
    lines = '\n'.join(['    b'] * 400_000)
    doc = f'Does it.\n\nArgs:\n    x: first\n{lines}\n'
    start = time.monotonic()
    parsed = docstrings.parse(doc)
    assert time.monotonic() - start < 3
    assert parsed.params['x'].startswith('first b b')


def test_M2_D2_continuation_lines_still_join_with_single_spaces() -> None:
    parsed = docstrings.parse(
        'Does it.\n\nArgs:\n    x: first part\n        second part\n'
        '    y: other\n')
    assert parsed.params == {'x': 'first part second part', 'y': 'other'}

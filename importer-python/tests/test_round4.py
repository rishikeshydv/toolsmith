"""Tests for the fixes after the fourth M2 verification."""

import io
import tarfile

from toolsmith_importer import analyzer
from toolsmith_importer import repo


def _analyze(source: str) -> analyzer.Analysis:
    return analyzer.analyze([analyzer.SourceFile('m.py', source)])


def test_M2_D3_a_docstring_of_only_a_byte_order_mark_gets_a_plain_description(
) -> None:
    result = _analyze('def f(x: int) -> None:\n    """﻿"""\n')
    assert [d['description'] for d in result.definitions] == ['Calls f.']


def test_M2_D3_deeply_nested_forward_references_do_not_crash() -> None:
    hint = 'int'
    for _ in range(4):
        hint = repr('list[' * 150 + hint + ']' * 150)
    result = _analyze(f'def f(x: {hint}) -> None: ...\n')
    assert result.definitions == [] or len(result.definitions) == 1
    assert len(result.skipped) + len(result.definitions) >= 1


def test_M2_D3_a_repo_file_with_an_undecodable_name_is_left_out() -> None:
    buffer = io.BytesIO()
    with tarfile.open(fileobj=buffer, mode='w:gz') as tar:
        for name, data in ((b'r/caf\xe9.py', b'def a(x: int): ...\n'),
                           (b'r/ok.py', b'def b(x: int): ...\n')):
            info = tarfile.TarInfo(name.decode('utf-8', 'surrogateescape'))
            info.size = len(data)
            tar.addfile(info, io.BytesIO(data))
    notes: list[str] = []
    files = repo.read_python_files(buffer.getvalue(), notes=notes)
    assert [f.path for f in files] == ['ok.py']
    assert any('not valid text' in n for n in notes)

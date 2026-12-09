"""Throws odd Python source at the analyzer.

Whatever the source, `analyze` must either return a result in which every
function is accounted for, or raise `SourceError` saying where. It must never
crash, and everything it returns must survive being sent as JSON.
"""

import json
import random
import re

import pytest

from toolsmith_importer import analyzer

ANNOTATIONS = [
    'int', 'str', 'float', 'bool', 'bytes', 'None', 'list', 'dict', 'tuple',
    'list[int]', 'dict[str, int]', 'dict[int, str]', 'tuple[()]',
    'tuple[int, ...]', 'tuple[int, str]', 'int | None', 'Optional[int]',
    'Union[int, str]', 'Literal["a", "b"]', 'Literal[1, 2]', 'Literal[1e999]',
    'Literal["\\ud800"]', 'Literal[b"x"]', 'Literal[None]', 'Annotated[int, 1]',
    'Callable[[], None]', 'Any', 'object', '"int"', '"Nope"', '"int |"',
    'datetime.date', 'Path', 'set[str]', 'frozenset[int]', 'Sequence[str]',
    'Mapping[str, Any]', 'type[int]', 'list[list[list[int]]]', 'Foo', 'X.Y.Z',
    'int | str | None | bytes', 'Literal[0x' + 'f' * 400 + ']',
]
DEFAULTS = [
    '', ' = None', ' = 1', ' = 0.5', ' = "s"', ' = "\\ud800"', ' = 1e999',
    ' = -1e999', ' = 10**30', ' = 123456789012345678901234567890',
    ' = []', ' = {}', ' = (1, 2)', ' = [1, "a", None]', ' = {"a": 1}',
    ' = object()', ' = lambda: 1', ' = ...', ' = b"x"', ' = True', ' = 1+2',
]
DOCSTRINGS = [
    '', '"""Short."""', '"""Has Args.\n\n    Args:\n        a: first\n    """',
    '"""NUL \\x00"""', '"""Lone \\ud800"""', '"""' + 'x' * 3000 + '"""',
    '"""Emoji \U0001f44b and é."""', '"""\n\n   \n"""',
]
NAMES = ['f', 'g', '_h', 'ok_name', 'x' * 80, 'café', 'class_', 'lambda_']


def make_function(rng: random.Random, name: str) -> str:
    params = []
    for i in range(rng.randint(0, 4)):
        annotation = rng.choice(ANNOTATIONS)
        default = rng.choice(DEFAULTS) if rng.random() < 0.4 else ''
        params.append(f'p{i}: {annotation}{default}')
    if rng.random() < 0.1:
        params.append('*args')
    if rng.random() < 0.1:
        params.append('**kwargs')
    # Parameters after a default must have one too; keep the source valid.
    seen_default = False
    fixed = []
    for p in params:
        if ' = ' in p:
            seen_default = True
        elif seen_default and not p.startswith('*'):
            p += ' = None'
        fixed.append(p)
    prefix = rng.choice(['', 'async ', ''])
    decorator = rng.choice(['', '', '@staticmethod\n'])
    doc = rng.choice(DOCSTRINGS)
    return (f'{decorator}{prefix}def {name}({", ".join(fixed)}):\n'
            f'    {doc}\n    return 1\n')


def make_source(rng: random.Random) -> str:
    parts = [
        'from typing import Any, Annotated, Callable, Literal, Mapping, '
        'Optional, Sequence, Union\n'
        'import datetime\nfrom pathlib import Path\n']
    if rng.random() < 0.2:
        parts.append('__all__ = ["f", "g", "missing", "Klass"]\n')
    for _ in range(rng.randint(1, 5)):
        shape = rng.random()
        name = rng.choice(NAMES)
        fn = make_function(rng, name)
        if shape < 0.15:
            fn = ''.join('    ' + line + '\n' for line in fn.splitlines())
            fn = f'class Klass:\n{fn}'
        elif shape < 0.3:
            fn = ''.join('    ' + line + '\n' for line in fn.splitlines())
            fn = f'if True:\n{fn}'
        elif shape < 0.4:
            fn = ''.join('    ' + line + '\n' for line in fn.splitlines())
            fn = f'try:\n{fn}except Exception:\n    pass\n'
        elif shape < 0.45:
            fn = ''.join('        ' + line + '\n' for line in fn.splitlines())
            fn = f'match 1:\n    case 1:\n{fn}'
        parts.append(fn)
    return '\n'.join(parts)


def check(source: str, label: str) -> str:
    try:
        result = analyzer.analyze([analyzer.SourceFile('f.py', source)])
    except analyzer.SourceError as e:
        assert e.issues, label
        assert all(i.file == 'f.py' and i.message for i in e.issues), label
        return 'refused'
    # Everything must survive being sent as JSON, exactly.
    text = json.dumps(result.definitions, allow_nan=False)
    assert json.loads(text) == result.definitions, label
    # No NUL or lone surrogate may reach a database.
    assert not analyzer._find_unstorable(result.definitions), label
    for definition in result.definitions:
        valid_name = re.fullmatch(
            r'[A-Za-z][A-Za-z0-9_-]{0,63}', definition['name'])
        assert valid_name, (label, definition['name'])
        assert definition['description'].strip(), label
        assert definition['inputSchema']['type'] == 'object', label
        for prop in definition['inputSchema']['properties'].values():
            assert isinstance(prop, dict), label
    for skipped in result.skipped:
        assert skipped.item and skipped.reason, label
        assert len(skipped.reason) < 600, (label, skipped.reason[:80])
    names = [d['name'] for d in result.definitions]
    assert len(names) == len(set(names)), label
    # The response must also be encodable, which is what the HTTP layer needs.
    json.dumps(
        [[s.item, s.reason] for s in result.skipped] + result.warnings,
        allow_nan=False).encode('utf-8')
    return 'analyzed'


@pytest.mark.parametrize('seed', range(40))
def test_M2_D3_fuzz_random_sources_never_crash(seed: int) -> None:
    rng = random.Random(seed)
    outcomes = {'refused': 0, 'analyzed': 0}
    for i in range(250):
        outcomes[check(make_source(rng), f'seed {seed} #{i}')] += 1
    assert outcomes['analyzed'] > 20


def test_M2_D3_fuzz_garbled_text_never_crashes() -> None:
    rng = random.Random(1234)
    base = make_source(random.Random(7))
    for i in range(600):
        chars = list(base)
        for _ in range(rng.randint(1, 6)):
            pos = rng.randrange(len(chars))
            action = rng.random()
            if action < 0.4:
                del chars[pos]
            elif action < 0.8:
                chars.insert(pos, rng.choice('()[]{}:,"\'\\\n\t \x00\ud800#@*'))
            else:
                chars[pos] = rng.choice('abc012 ')
        check(''.join(chars), f'garbled #{i}')

"""M9: hostile classes never run code and never hang or blow up the importer."""

import json
import time

from toolsmith_importer import analyzer


def run(*files: tuple[str, str]) -> analyzer.Analysis:
    return analyzer.analyze(
        [analyzer.SourceFile(path, text) for path, text in files])


def test_M9_T3_a_model_that_expands_exponentially_is_refused():
    # Ten classes of ten fields, each field the next class: 10**10 leaves if
    # every reference were expanded in full.
    lines = ['from pydantic import BaseModel', '']
    for i in range(10):
        lines.append(f'class C{i}(BaseModel):')
        nxt = f'C{i + 1}' if i < 9 else 'int'
        lines.extend(f'    f{j}: {nxt}' for j in range(10))
        lines.append('')
    lines += ['def f(c: C0) -> int:', '    return 1']
    started = time.monotonic()
    result = run(('m.py', '\n'.join(lines)))
    assert time.monotonic() - started < 5
    assert result.definitions == []
    assert 'too large' in result.skipped[0].reason


def test_M9_T3_an_enum_with_a_huge_number_of_members_is_refused():
    members = '\n'.join(f'    M{i} = {i}' for i in range(2000))
    result = run(('m.py', f'''from enum import Enum


class E(Enum):
{members}


def f(e: E) -> int:
    return 1
'''))
    assert result.definitions == []
    assert 'more than 500' in result.skipped[0].reason


def test_M9_T3_a_circular_inheritance_does_not_loop():
    result = run(('m.py', '''from pydantic import BaseModel


class A(B):
    a: int


class B(A):
    b: int


def f(a: A) -> int:
    return 1
'''))
    assert result.definitions == []


def test_M9_T3_dynamic_bases_and_metaclasses_are_not_followed():
    result = run(('m.py', '''from pydantic import BaseModel

bases = (BaseModel,)


class A(*bases):
    a: int


class B(make_base()):
    b: int


class C(BaseModel, metaclass=Meta):
    c: int = 1


def f(a: A, b: B) -> int:
    return 1


def g(c: C) -> int:
    return 1
'''))
    assert [d['name'] for d in result.definitions] == ['g']
    assert 'f' in result.skipped[0].item


def test_M9_T3_a_class_defined_under_a_condition_is_not_read():
    result = run(('m.py', '''import sys
from pydantic import BaseModel

if sys.version_info >= (3, 99):
    class Q(BaseModel):
        a: int
else:
    class Q(BaseModel):
        a: str


def f(q: Q) -> int:
    return 1
'''))
    assert result.definitions == []


def test_M9_T3_a_class_body_that_would_run_code_is_only_read():
    result = run(('m.py', '''import os
from pydantic import BaseModel


class Q(BaseModel):
    a: int
    os.system("echo hacked > /tmp/hacked")
    open("/etc/passwd").read()
    __import__("socket").create_connection(("example.com", 80))
    exec("raise SystemExit(1)")
    b = [x for x in range(10**9)]


def f(q: Q) -> int:
    return 1
'''))
    assert [d['name'] for d in result.definitions] == ['f']


def test_M9_T3_a_huge_default_is_carried_but_the_answer_stays_bounded():
    big = 'x' * 200_000
    result = run(('m.py', f'''from pydantic import BaseModel


class Q(BaseModel):
    a: str = "{big}"


def f(q: Q) -> int:
    return 1
'''))
    # The importer answers; the app later refuses a tool over 1 MB.
    assert len(json.dumps(result.definitions)) < 1_000_000


def test_M9_T3_many_aliases_of_one_class_are_cheap():
    lines = ['from pydantic import BaseModel', '',
             'class Q(BaseModel):', '    a: int', '']
    lines += [f'Q{i} = Q' for i in range(500)]
    lines += ['def f(q: Q) -> int:', '    return 1']
    started = time.monotonic()
    result = run(('m.py', '\n'.join(lines)))
    assert time.monotonic() - started < 5
    assert [d['name'] for d in result.definitions] == ['f']

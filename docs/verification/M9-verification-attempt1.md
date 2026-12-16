# M9 verification, attempt 1

Verifier: independent (did not build M9). Branch `mvp`. I did not modify source or tests, commit, or push. Scratch scripts are in `/tmp/m9v/` (outside the repo). The campaign agent folder was only read.

Legend: RAN = executed and observed; SOURCE = read in code; INFERRED = reasoned, not run.

## Verdicts

| Check | Verdict |
| --- | --- |
| M9-D1 (every function states runnable or not and why; nothing that lacks imports saved as runnable) | FAIL (partial) |
| M9-D2 (campaign folder: 22 schemas, all needing a runtime, route named, nothing run) | PASS |
| M9-D3 (class-typed parameters import with right schema and run in the sandbox) | PARTIAL: works for the main cases, three real schema/runtime mismatches (bugs 2 to 4) |
| M9-D4 (hostile classes never run code, never hang) | PASS (one amplification note, bug 5) |
| M9-D5 (M2 and M7 pass; 0-of-22 recorded) | PASS |

Overall: not ready to certify. D1 fails against its own wording, and D3 has schema-versus-sandbox mismatches.

## What I ran

- `uv --directory importer-python run pytest`: 208 passed (RAN).
- `SANDBOX_ALLOW_DEV_MACOS=1 uv --directory sandbox run pytest`: 79 passed, 6 skipped (5 need Linux bubblewrap, 1 needs `SANDBOX_TEST_NETWORK=1`) (RAN).
- `app/tests/m9-import.test.ts`: 3 passed. Together with the M2 files (import service, python client, isolated, fuzz, rounds 4 to 10, deadline, timing, openapi) and M7 (suggestions, real-model): 16 files passed, 1 skipped, 202 tests passed (RAN).
- Function-level regression: I took the pre-M9 importer (`b7d000a`, extracted with `git show` into `/tmp/m9v/old`) and the current importer, and ran both over 250 single files (repo `fixtures/`, 250 stdlib modules, json/email packages, the campaign agent's top-level modules). Result: 0 tools changed; 6 tools gained (functions that previously failed on class types); 59 tools lost. All 59 lost were files with `from .x import ...` where `.x` was not uploaded, now reported "needs a runtime: imports '.x', which is not in the upload". That is intended: the sandbox imports the whole file, so any function in it fails (I confirmed the shape with a relative-import file in the importer; INFERRED for the sandbox failure, but the sandbox loads the module as a whole, SOURCE).

## D2: the real campaign agent folder (RAN, read-only)

Uploaded `models.py` plus the 24 tool files, three layouts.

- Package layout (`campaign_performance_agent/models.py`, `campaign_performance_agent/tools/*.py`, relative `..models` resolves): 22 of 22 `@tool` functions are in `runtime_bound` with schemas; 33 functions in total are runtime-bound (11 are helpers such as `report_dataset_utils` that take a `ToolContext` but are not `@tool`); 1 created as a tool (`build_catalog_bundle`). Reason text: "needs a runtime: takes the injected context 'ctx: ToolContext', which only the running agent can supply. Use it through the service that runs it, for example by importing that service's MCP server".
- Flat layout (`models.py`, `tools/*.py`): same 22 of 22; 2 created tools (`build_catalog_bundle`, `metrics_for_question`, see bug 1).
- Tools folder only, models not uploaded: 0 of 22 get a schema; each is skipped with "parameter 'args' has an unsupported type (X: imported from '..models', which is not in the upload); also needs a runtime ...". The missing file is named, as required.
- Schema check: `aggregate_report` input read against `models.py::AggregateReportInput`: fields `group_by`, `metrics`, `filters` (nested `ReportDatasetFilter` with required `field`, `op`), `order_by`, `limit` default 50 all correct. `ctx` is absent; the schema is nested under `args`, which matches the function signature.
- Nothing executed: SOURCE (no `exec`, `eval`, `import_module`, `compile`, `__import__` anywhere in `importer-python/src`; only `ast.literal_eval` on a literal node) and RAN (side-effect markers, below).
- Before M9: the pre-M9 importer on the same 25 files made 0 of 22 tools (RAN, `/tmp/m9v/oldreal.py`). This is the 0-of-22 starting point for D5.

## D1 findings

Meets: an injected context without default, or an import of an uploaded-but-missing relative module, makes the function runtime-bound, not saved, with a plain reason and the MCP route (RAN: `ToolContext` plain, `Optional[ToolContext]`, `pp.ToolContext` via module attribute, string annotation `"ToolContext"`, keyword-only; a missing `.nothere` import).

Does not meet:
- A function that imports a package the sandbox lacks is still saved as an ordinary tool (RAN): `import requests` function is created and fails in the sandbox with `ModuleNotFoundError: No module named 'requests'`. The handoff (deviation 2) admits this. D1 and plan T1 say it must be reported. Same for the network and database client check named in the spec, which is not implemented.
- In the real folder, `build_catalog_bundle` (`tools/__init__.py`, imports `penguiflow.node`, `penguiflow.registry`) is saved as a runnable-looking tool and `metrics_for_question` (`metric_coverage.py`, `from campaign_performance_agent.answer_rubric import ...` that is not uploaded) is saved in the flat layout. Neither can run in the sandbox. In the package layout `metrics_for_question` is not saved, so the verdict depends on how files are named in the upload.
- For tools that are saved, the report states no "can run" verdict at all. D1's first clause ("for every function the report states whether it can run and why") is only met for runtime-bound ones. (SOURCE: `report.ts` and `m9-import.test.ts` only carry `runtimeBound`.)
- An injected type imported under an alias is not recognised: `from penguiflow.planner import ToolContext as TC` gives "parameter 'ctx' has an unsupported type (TC)" with no runtime verdict and no route (RAN). Spec decision 1 is by type name, so this is a gap rather than a spec violation.

## D3 findings (sandbox differential, RAN)

I ran importer schema versus sandbox for each case (`/tmp/m9v/diff.py`). Good: dataclass (nested, default_factory, tuple, set), Enum/IntEnum (name vs value correctly by value), TypedDict (total, Required/NotRequired), NamedTuple (object and list form), Optional/Union/Literal, `Any`/`object` parameters (no regression; the earlier fixed bug is gone), `ToolContext | None = None` (left out of the schema, function runs with default), forward references, `TYPE_CHECKING` imports, `from __future__ import annotations`, models in other files through relative imports (existing tests), return values that are dataclasses, enums, lists of dataclasses. Pydantic models run correctly when pydantic is pinned (I ran with pydantic 2.12.5 pins: valid args run, `"limit": "x"` raises `ValidationError`, string `"7"` is coerced to 7 by pydantic). Without the pin the call fails with `No module named 'pydantic'` (documented limit 3; the importer does not warn, so a model tool looks runnable until its first call).

Sandbox does not validate against the schema (it only builds objects), so enforcement of required/enum/type belongs to the gateway; the sandbox accepts e.g. `kind: "c"` for a `Literal["a","b"]` and `u: 1.5` for `Union[int,str]`. That is not an importer bug, but D3's "runs correctly" holds only for valid input.

Bugs:

2. `Sequence[Item]`, `Mapping[str, Item]`, `Iterable[Item]` of dataclasses/models: schema says array/object of `Item`, but the harness only handles `list/set/frozenset/tuple/dict` origins, so the function receives raw dicts. Repro: `@dataclass class Item: name: str` and `def run(items: Sequence[Item]) -> str: return items[0].name`, call `{"items":[{"name":"a"}]}`. Result: `AttributeError: 'dict' object has no attribute 'name'` (RAN). Cause: `sandbox/src/toolsmith_sandbox/harness.py::_coerce`, origin check at `if origin in (list, set, frozenset)`.
3. A dataclass field with `field(init=False)` is listed as an input (`b`, default 5). Sending it raises `TypeError: D.__init__() got an unexpected keyword argument 'b'` (RAN). Repro: `b: int = dataclasses.field(init=False, default=5)`, call `{"x":{"a":1,"b":2}}`.
4. A class rebound after definition (`@dataclass class M: a: int` then `M = dict`) is still read as the class (RAN: schema shows `a: integer required`; at run time `M` is `dict`). Minor; the last class definition wins correctly when a class is defined twice.

Also noted (not bugs): self-referential and over-deep models become `{"type":"object"}` at the recursion point with a warning, so a recursive child's fields are not described; they run fine. Not read, honestly skipped with a reason: `InitVar`, `enum.auto()` values, `NewType`, `Union` aliases (`AB = Union[A, B]`), functional `NamedTuple`/`TypedDict`, `RootModel`, generics `Box[int]`, classes under `if`/`try`.

## D4: hostile inputs (RAN through `isolated.run`, as the API does)

- Limits are exact: 500 fields OK, 501 refused ("more than 500 fields"); 500 enum values OK, 501 refused; nested total 5000 OK, 5500 refused with the path; depth 8 expanded, 9+ cut with a note; "billion laughs" (40 levels each used twice, also list/dict/optional variants) finished in about 0.1 s with a cut or a "too large" refusal; 50,000-field model (989 KB) refused in 0.2 s; 20,000 classes in 0.2 s.
- Recursion: self-recursive, mutually recursive, cyclic inheritance, self inheritance, cyclic imports between files, import alias cycles, `A = A`, `B = C; C = B`: all finished instantly, without hang, skipped or cut with notes.
- Deep expressions: a 3000-deep or 100,000-deep `list[...]` annotation gives a clean `source_error` ("too many nested parentheses", the parser limit); a 3000-deep string annotation and a 3000-deep inheritance chain are skipped with "nested too deeply to read".
- Nothing executed: classes with `__import__("os").system("touch ...")` and `open(..., "w")` in defaults and bodies, a metaclass, `__init_subclass__`, a decorator, `dataclass(init=os.system(...))`, a parameter default that calls `os.system`, module-level `os.system`. Analysed both in the isolated child and in-process: no marker file was ever created (`/tmp/m9v/PWNED*` empty after each run). Classes with dynamic bases, metaclasses or called decorators were not read (skipped), a plain-bodied subclass of the "evil" class was read and its call defaults were treated as plain defaults.
- Name handling: two same-named classes in two files, picked correctly by import form (`from a import M` versus `b.M`); a parameter named like a class does not confuse resolution; same-file redefinition uses the last one.
- 5. (note, low) Output amplification: a 125 KB file with 3000 functions each taking a 500-field model gives a 65 MB importer answer in 4.7 s (RAN). 25,000 such functions end in `TooHeavyError`, which the API turns into a 400 (handled). The app caps each tool at 1 MB but I saw no cap on the sum. Risk is memory/time in the app, not a hang or code execution.

## D5

M2 and M7 test files pass (above). Importer regression: no existing tool definition changed on 250 single-file corpora. The only behaviour change for old inputs is the intended runtime-bound verdict for files with unresolved relative imports. 0-of-22 starting point: recorded above (pre-M9 importer: 0 of 22 tools; the repo's M9 docs also say 0 of 22 with 104 skipped, I measured 105 with 25 files).

## Not checked

- Real Linux sandbox (bubblewrap/gVisor); I only ran the macOS dev backend.
- The running app end to end (real Next.js server + real importer over HTTP); I ran the app's vitest with recorded importer answers and the importer through its Python entry points and `isolated.run`, not the FastAPI HTTP route.
- Real model suggestion step with `class` inputs (M7 real-model test is skipped without a key).
- App-side behaviour for the 65 MB answer.
- Whether the gateway enforces the schema on class-typed arguments before calling the sandbox (assumed, since the sandbox does not).

## Bug list (short)

1. D1: functions importing a package the sandbox lacks, or an un-uploaded absolute module, are saved as normal tools (`requests` example; real folder: `build_catalog_bundle`, flat-layout `metrics_for_question`); saved tools get no runnable verdict. Verdict-changing.
2. `Sequence/Mapping/Iterable[Model]` arrive as raw dicts.
3. `field(init=False)` is offered as an input and then rejected.
4. A class rebound later (`M = dict`) is still described as the class.
5. Large output amplification (65 MB from 125 KB), no aggregate cap seen in the app.
6. `import ... as` alias of `ToolContext` is not recognised as injected (reported as an unsupported type, no runtime verdict).

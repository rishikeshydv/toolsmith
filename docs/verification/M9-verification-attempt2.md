# M9 verification, attempt 2

Verifier: independent (did not build or fix M9). Branch `mvp`, commit 40b5bfd. I did not modify source or tests, commit or push. Scratch scripts are in `/tmp/m9v2/` (and the attempt-1 ones in `/tmp/m9v/`). The campaign agent folder was only read.

Legend: RAN = executed and observed; SOURCE = read in code; INFERRED = reasoned, not run.

## Verdicts

| Check | Verdict |
| --- | --- |
| M9-D1 (every function states runnable or not and why; nothing that lacks imports saved as runnable) | PARTIAL. All attempt-1 repros are fixed, but "never saved as a tool that looks runnable" is still false for common shapes (bugs 1 to 3) |
| M9-D2 (campaign folder: 22 schemas, all needing a runtime, route named, nothing run) | PASS |
| M9-D3 (class-typed parameters import with the right schema and run in the sandbox) | PASS (attempt-1 bugs 2 and 3 fixed; only contrived leftovers, bugs 5 to 7) |
| M9-D4 (hostile classes never run code, never hang) | PASS (the 65 MB amplification is now capped) |
| M9-D5 (M2 and M7 pass; 0-of-22 recorded) | PASS |

Overall: not yet certifiable on D1 read strictly. If the owner accepts "static check of unconditional top-level imports of uploaded or library modules, sandbox remains the authority" (which is what the spec's own Implementation Decisions say), D1 is a PASS and bugs 1 to 3 become known limits to document. I would fix bug 1 (src layout) regardless, and rethink the default (see the last section).

## Tests run (RAN)

- `uv --directory importer-python run pytest`: 221 passed.
- `SANDBOX_ALLOW_DEV_MACOS=1 uv --directory sandbox run pytest`: 80 passed, 6 skipped (Linux-only or network-only).
- `pnpm --dir app exec vitest run tests/m9-import.test.ts`: 5 passed. Plus all M2 files (deadline, fuzz, import-service, isolated, openapi, python-client, rounds 4 to 10, timing), M6 python-files-sent, M7 suggestions, M9: 17 files, 207 tests passed.

## Attempt-1 repros, each re-run

| # | Attempt-1 finding | Now | How |
| --- | --- | --- | --- |
| 1 | `import requests` function saved as ordinary tool | runtime-bound, not saved, reason "imports 'requests', which the sandbox does not have..." | RAN (`imp.py plain_requests`) |
| 1b | Real folder: `build_catalog_bundle` (pkg layout) and `metrics_for_question` (flat layout) saved | neither saved, both runtime-bound with named libraries | RAN (`/tmp/m9v/real.py pkg`, `flat`) |
| 1c | Saved tools state no "can run" | answer has `runnable`; app puts "can run in the sandbox (...)" first in warnings | RAN (API via TestClient: `runnable` 300 for 300 saved tools); app test RAN |
| 2 | `Sequence[Item]` arrives as dicts | built element-wise; also nested, `Mapping[str, Sequence[Item]]`, Optional, Union, Iterable, Collection, MutableSequence, `abc.Sequence`, `abc.Set`, 200,000 items | RAN in the macOS sandbox (`sb.py`) |
| 3 | `field(init=False)` offered as input | omitted from schema; sandbox builds the object without it; sending it still fails (as it should, it is not an input) | RAN |
| 4 | Class rebound (`M = dict`) still read as class | skipped with "the name is reassigned after the class" | RAN (for plain assignment and `def M`); other forms still slip through (bug 6) |
| 5 | 65 MB answer | a 130 KB file with 3000 functions over a 500-field model now gives 323 definitions, 2677 skipped with "the answer is too large (more than 8 MB of schemas)...", total response 8.07 MB, valid JSON, 0.7 s | RAN through `/v1/analyze` |
| 6 | `ToolContext as TC` not recognised | recognised as injected (also `TC \| None`, keyword-only, `pp.ToolContext` and `penguiflow.planner.ToolContext`) | RAN |

## D1: the new rule, attacked

Rule (SOURCE `classes.py::third_party_imports`, `analyzer.py::_runtime_reasons`): unconditional top-level imports (not under `if`/`try`), followed through the uploaded files an import leads to. Standard library and uploaded files pass. Any other first name must be in `IMPORTER_AVAILABLE_PACKAGES`, which is empty by default. `pydantic` is exempt (warned instead).

Correct (RAN): plain, aliased (`import requests as r`, `from requests import get as g`), submodule (`import yaml.constructor`, `from numpy.linalg import norm`), dotted standard library (`os.path`, `xml.etree...`, `concurrent.futures`), `__future__`, relative import into an uploaded file that imports a library (both files runtime-bound), `from . import b`, three-file chain, import cycle (finished, no hang), `src/pkg` transitive library through an absolute import, library in an uploaded package `__init__` reached by `import sub.mod` or `from sub import mod`, relative import above the upload ("not in the upload"), import of a missing local module, a function with a defaulted `ToolContext` still runtime-bound because of the `penguiflow` import.

Gaps (RAN, both importer answer and the real sandbox):

1. **Absolute import of a sibling in a `src/` layout is "runnable" but fails.** Upload `src/pkg/__init__.py`, `src/pkg/a.py` (`from pkg.b import g` ...), `src/pkg/b.py`. Importer: `a.py::run` is saved and listed as runnable. Sandbox: `ModuleNotFoundError: No module named 'pkg'`. Cause: `_module_known` matches by path suffix (`'/pkg/'` inside `src/pkg/`), but the sandbox puts only the work folder on `sys.path`. Flat `a.py`+`b.py` and `p/a.py` with `from .b import g` run fine (RAN). Medium, because `src/` is the common layout.
2. **A folder or file named like a library hides that library.** Upload `tools/yaml/x.py` and `a.py` with `import yaml`: runnable by the importer, sandbox fails `No module named 'yaml'`. Same for `requests/other.py` or any path segment (`_segments` holds every folder name). Low to medium.
3. **Guarded and lazy imports are invisible.** `try: import requests except ImportError: requests = None` (function then fails with `'NoneType' object has no attribute 'get'`), `if sys.version_info...: import requests`, an import inside the function body, `__import__("requests")`, `importlib.import_module`, an import under `with`, `for` or `match`: all saved as runnable (RAN, sandbox failure confirmed for try/except and in-body). This is a stated design choice (conditional imports "may never run"), but the report line says "can run in the sandbox (they use only the standard library, the uploaded files and pinned packages)", which overstates what a static look can know. The in-body import is the most common lazy-import style. Medium for the wording, low for the logic.
4. A missing relative import inside an uploaded helper is not followed (`a.py: from b import g`; `b.py: from .nothere import q`): `a.py::f` is saved as runnable while `b.py::g` is runtime-bound (RAN). The handoff admits this ("transitive checks cover libraries only"). Low.
5. Same bound name from two imports hides the first: `import requests` then `from os import path as requests` is runnable (`_collect_imports` keys by bound name, last wins). Contrived.
6. Stdlib is judged by the importer's own interpreter (`sys.stdlib_module_names`, Python 3.13 here): `distutils`, `imp`, `asyncore` are flagged lacking (correct on 3.13), `msvcrt`, `winreg`, `tkinter`, `readline` count as standard library and so as runnable on a Linux sandbox. If importer and sandbox run different Python versions the answer can be wrong. INFERRED for the version skew; the `msvcrt` list RAN.

## App report (RAN `m9-import.test.ts` plus SOURCE `importers/python.ts`)

- The "can run" line is first in `warnings` when any saved tool is runnable; it is absent when none is. It only names tools that survived the 1 MB per-tool cut (`kept` filter). 300 runnable names give 50 names and "and 250 more", line under 2000 characters (test, RAN).
- The cap is by count (50), and tool names are at most 64 characters, so the line is at most about 3.5 KB (SOURCE).
- `ImportReport` has no per-tool field; the verdict is a warning string only (handoff admits it). The line also lists pydantic tools as "can run" while a separate warning says they need pydantic pinned; slightly contradictory. The pydantic warning also appears when every tool was runtime-bound and none was saved (RAN, `cls.py pydantic_all_skipped`), because `table.pydantic_used` ignores what was kept. Cosmetic.

## 8 MB answer cap (RAN)

`analyzer.MAX_ANSWER_BYTES` is checked before each public function is built, so the answer overshoots by at most one definition (323 definitions of 26 KB = 8.4 MB). The cut never truncates JSON: later functions become `Skipped` with a clear reason, the response stayed valid JSON in all runs. Runtime-bound schemas count. Not counted: the echoed `files` (up to 10 MB), the `skipped` list, and suggestion `candidates` (capped at 500 entries; 3000 private functions gave 500 candidates and a 12.2 MB response). So the total response can still reach about 8 MB plus 10 MB plus candidates. That is bounded, not a hang; the app's own caps decide what it keeps.

## Sandbox coercion (RAN, macOS dev backend)

All good: nested `Sequence[Sequence[Item]]`, `Mapping[str, Sequence[Item]]`, `Optional[Sequence[Item]]` (None and given), `Union[Sequence[Item], str]` with both kinds, `Iterable`, `Collection`, `MutableSequence` (mutable), `abc.Sequence`, `AbstractSet[FItem]` (deduplicates), `Sequence[str]`, bare `Sequence`, 200,000 items in 0.7 s, depth 4. Invalid inputs fail with a plain error, not a hang: element missing a field -> `TypeError ... unexpected keyword argument`, element not an object -> `expected an object for Item`, `AbstractSet[Item]` of an unhashable dataclass -> `unhashable type` (the schema offers it, Python cannot). Passing a dict where a sequence is expected is passed through as a dict (the sandbox does not validate; the gateway must). Depth beyond 32 nested hints is left as raw JSON (the importer stops expanding at depth 8, so only hostile hints reach it).

## Other checked items

- `init=False`: omitted for `field(init=False)`, `field(default=1, init=False)`, `dataclasses.field(init=False)`. Not detected: `field(**{"init": False})`, `init=bool(0)`, and the class-level `@dataclass(init=False)` (fields still listed; the sandbox build would fail, INFERRED).
- Rebinding: detected for `M = dict` and `def M()`. Not detected (class still described): `from json import JSONDecoder as M` after the class, `for M in ...`, tuple target `M, other = ...`; a rebinding under `if` is deliberately ignored. Contrived, low (bug 6).
- Aliased `ToolContext`: handled for `as TC`, `import ... as pp`, dotted attribute; a second-level alias (`Ctx = TC`) is "unsupported type (Ctx)" with the runtime reason; a user class that happens to be named `ToolContext` is also treated as injected (by design, name based).
- Pydantic warning: appears for pydantic models and for a saved tool whose file or helper imports pydantic; it disappears when `pydantic` is in `IMPORTER_AVAILABLE_PACKAGES`.

## D2: the real folder (RAN, read-only)

Path `/Users/rishikesh.yadav/Desktop/lgads/agents/ai-campaign-performance/src/campaign_performance_agent/tools` plus `models.py`, 25 files.

- Package layout: 22 of 22 `@tool` functions in `runtime_bound` with input schemas, 0 definitions created, 34 runtime-bound in total (22 tools, 11 non-tool helpers, `build_catalog_bundle`), 107 skipped.
- Flat layout: 22 of 22, 0 created, 34 runtime-bound, 107 skipped.
- Tools only (no `models.py`): 0 of 22 get a schema, each skipped naming `'..models', which is not in the upload`, plus the runtime reason.
- Why each is runtime-bound: all 22 take `ctx: ToolContext` without default and import `penguiflow` (22 of 22). Eleven also import relative modules that are not in the upload (`..services`, `..db`, `..config`, `..metric_catalog`, `..clients.*`); `agentiv`, `campaign_mcp`, `httpx`, `markdown_it`, `penguiflow_a2a` also appear. No tool has a reason other than ctx plus libraries; 3 tools have a no-argument `args`, 19 have fields.
- With `IMPORTER_AVAILABLE_PACKAGES=penguiflow,agentiv,campaign_mcp,httpx,markdown_it,penguiflow_a2a,campaign_performance_agent,pydantic`: the 22 schemas are byte-identical to the default run (RAN, comparison script); the 22 stay runtime-bound, now only because of `ctx` (17 with one reason, the rest also for un-uploaded relative imports). The only difference is that `build_catalog_bundle` (and `metrics_for_question` in the flat layout) become saved and "runnable" again, because the operator declared its libraries available. So the earlier result (22 real schemas, 22 need a runtime, route named) holds either way; the setting only moves the non-tool helpers.
- Schema spot check: `aggregate_report` matches `AggregateReportInput` (list fields, nested filter with required `field` and `op`, `limit` default 50), nested under `args`. Nothing executed (SOURCE: no `exec`/`eval`/`import_module`; RAN: no side-effect marker created).

## D5: regression against M2/M7

- M2, M6 and M7 vitest files and the importer pytest suite pass (above).
- Corpus diff old (`b7d000a`) versus new, 250 single files (repo fixtures, stdlib modules, the campaign agent's top-level modules): 0 changed definitions, 5 gained, 70 lost (attempt 1: 59). Every lost function has a stated runtime reason: un-uploaded relative imports (the large majority), `pandas`, `penguiflow`, and first-party absolute imports (`learning_control_plane_...`). This is the intended behaviour change, but note it is wider than attempt 1: ordinary M2 imports of a file with a third-party import used to be saved and are now refused.
- 0-of-22 starting point: pre-M9 importer on the same files made 0 of 22 tools (attempt 1, RAN with `/tmp/m9v/oldreal.py`); now 22 of 22 described and none misleadingly offered.

## Is an empty default package set sensible?

No, not as it stands. My reasoning, from the code and the earlier M5 decisions:

1. **Dependencies are pinned per server (M5: exact pins, installed per call), but the importer's list is one global environment variable of the importer process.** The app does not send the server's pins to the importer (grep of `importers/python.ts`: no requirements field), and the variable is not in the README or any env example (only the code and the handoff mention it). So a normal user who pinned `numpy==...` on their server still gets every function that imports numpy refused at import, with a message that says the package is not among "the pinned packages". The user cannot fix that from the product; an operator has to restart the importer with a different env var. That is the opposite of the stated goal.
2. **A refusal is stronger than the evidence.** The statement "cannot run" is certain for a missing `ToolContext` or a missing uploaded file. For a third-party package it is only "cannot run unless pinned", exactly like the pydantic case, which the same code treats as a warning and still saves.
3. Pure libraries (numpy, dateutil, yaml, pydantic-style) work once pinned; network clients (`requests`, `httpx`) do not in this sandbox (no network) however they are pinned. A single empty list treats both the same.
4. Import names differ from pip names (`yaml` / `PyYAML`, `dateutil` / `python-dateutil`); the operator must list import names, a second place to go wrong.

What I would change:
- Make the per-server pins part of the import request (the app knows them), and give the importer the available set per request, with the env variable only as an extra global list. Then "not pinned" is a statement about this server and the user can act on it ("pin numpy in the server's requirements").
- Until then, split the third-party reasons from the certain ones: keep runtime-bound (not saved) for injected contexts and missing uploaded files; for a library that is merely not in the list, save the tool but warn first in the report ("needs these packages pinned to run: numpy, yaml"), as pydantic is handled today, and keep `runnable` for tools without such imports. Keep a built-in "never available" list for agent frameworks (`penguiflow`, `agentiv`, ...) so those stay runtime-bound.
- Fix the report wording: "can run" only after the listed limits; say what is not checked (lazy, guarded and dynamic imports).
- Document `IMPORTER_AVAILABLE_PACKAGES` in the README and an env example.

## Not checked

- The real Linux sandbox (bubblewrap/gVisor); only the macOS Seatbelt dev backend.
- The running Next.js app end to end over HTTP against the real importer; I used the importer's FastAPI app through `TestClient` and the app's vitest with recorded answers.
- Real model suggestions with the new reasons (the M7 real-model test needs a key).
- The gateway enforcing the schema on class arguments.
- Behaviour with a pinned package actually mounted in the sandbox (I did not pin anything).

## Bug list (exact repros in `/tmp/m9v2/`)

1. D1, medium: `src/pkg/a.py` with `from pkg.b import g`, `src/pkg/b.py`, `src/pkg/__init__.py` -> importer says runnable, sandbox `No module named 'pkg'` (`imp3.py src_layout_abs_import`, `sb2.py` third case).
2. D1, low-medium: `tools/yaml/x.py` plus `a.py` with `import yaml` -> importer runnable, sandbox fails (`imp3.py yaml_folder_collision`).
3. D1, medium (wording) / low (logic): guarded (`try`/`if`), in-body, `__import__`, `importlib` imports are not seen, yet the report claims "can run in the sandbox (they use only the standard library, the uploaded files and pinned packages)" (`imp.py try_requests inbody dunder_import importlib`, `sb2.py` fourth and fifth case).
4. D1, low: missing relative import inside an uploaded helper not followed (`imp.py missing_rel_in_helper`).
5. D1, low: same bound name from two imports hides the first (`imp.py same_name_overwrite`); stdlib judged by the importer's own Python (`msvcrt` counts as runnable).
6. D3, low: rebinding by `from x import M`, `for M in`, tuple target not detected (`cls.py rebind_import`, `rebind_augassign_and_for`, `rebind_with_as_and_tuple`); `@dataclass(init=False)` and dynamic `field(**{...})` not detected.
7. Report, cosmetic: pydantic warning appears when no tool was saved; pydantic tools are listed as "can run" next to a warning that they need pinning.
8. Design, medium: empty default package set refuses normal pinned-package tools with no way to override from the product (section above).

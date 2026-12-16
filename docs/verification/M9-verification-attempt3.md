# M9 verification, attempt 3

Verifier: independent (did not build or fix M9). Branch `mvp`, commit 78a08fa. I did not modify source or tests, commit or push. Scratch scripts are in `/tmp/m9v3/` (attempt 2: `/tmp/m9v2/`, attempt 1: `/tmp/m9v/`). The campaign agent folder was only read.

Legend: RAN = executed and observed; SOURCE = read in code; INFERRED = reasoned, not run.

## Verdicts

| Check | Verdict |
| --- | --- |
| M9-D1 (every function states runnable or not and why; nothing that lacks imports saved as runnable) | PASS with documented limits. The attempt-2 blockers (src layout, library-named folder, invisible imports, wording, server pins) are fixed or turned into per-tool warnings. Two new small gaps remain where a function is still listed as "no missing imports found" and fails (bugs 1 and 2); both are in the same class of "static look, sandbox is the authority" that the spec allows |
| M9-D2 (campaign folder: 22 schemas, all needing a runtime, route named, nothing run) | PASS |
| M9-D3 (class-typed parameters import with the right schema and run in the sandbox) | PASS |
| M9-D4 (hostile classes never run code, never hang) | PASS |
| M9-D5 (M2 and M7 pass; 0-of-22 recorded) | PASS |

Overall: M9 can be signed off now if the owner accepts that D1 is a static, conservative check (the spec's own wording: "advice shown in the report; the sandbox remains the authority"). Nothing blocks on a scenario the owner would meet in ordinary use. If the owner reads D1 strictly ("never listed as able to run when it cannot"), then bugs 1 and 2 below should be fixed first; each is a small change (see "What would make D1 strict").

## Tests run (RAN)

- `uv --directory importer-python run pytest`: 258 passed (attempt 2: 221).
- `SANDBOX_ALLOW_DEV_MACOS=1 uv --directory sandbox run pytest`: 80 passed, 6 skipped.
- `pnpm --dir app exec vitest run` on `m9-import.test.ts`, all 14 `m2-*.test.ts` and `m7-suggestions.test.ts`: 16 files, 205 tests passed. (`m7-real-model.test.ts` needs a key; not run.)
- The sandbox was not changed between attempts (git diff 40b5bfd..78a08fa touches no `sandbox/` file), so attempt-2's sandbox coercion results stand.

## Attempt-2 repros, each re-run

| # | Attempt-2 finding | Now | How |
| --- | --- | --- | --- |
| 1 | `src/pkg/a.py` with `from pkg.b import g`: importer "runnable", sandbox `No module named 'pkg'` | Not saved, runtime-bound: "imports 'pkg.b', which the upload keeps in 'src/pkg/b.py', but the sandbox finds modules only at the top of the upload". Same for `tools/a.py` doing `from b import g` or `import b`. Sandbox fails exactly these (importer and sandbox agree on 21 cases, table below) | RAN (`imp_cases.py`, `sb_cases.py`) |
| 2 | `tools/yaml/x.py` hides `import yaml` | `import yaml` is a library again: saved with warning "imports 'yaml', which must be pinned", not in `runnable`; with `PyYAML==6.0` pinned it is clean. Same for `tools/yaml/__init__.py`, `src/yaml/__init__.py`. A nested `tools/json/` folder or `tools/json.py` correctly does not hide stdlib `json` (sandbox returns the stdlib result) | RAN |
| 3 | Guarded and lazy imports invisible, wording overstated | Seen now (as a warning "may fail at run time", not a refusal) for: in-body `import`/`from`, `try`, `if`, `with`, `for`, `__import__("x")`, `importlib.import_module("x")`, `il.import_module`, dynamic names ("a module chosen at run time"), async functions. Wording changed to "no missing imports found (not a guarantee that they run: ...)". Not seen: `from importlib import import_module as im; im("x")`, `eval("__import__(...)")`, lazy imports in a helper the function calls (documented), `from lib import *` (bug 1) | RAN (`verd.py`) and SOURCE (`python.ts` line 268) |
| 4 | Missing relative import inside an uploaded helper not followed | Followed: `a.py::f` runtime-bound with "imports '.nothere' (in 'p/b.py'), which is not in the upload"; sandbox fails the same way (`No module named 'p.c'`) | RAN |
| 5 | Same bound name hides the first import | Both judged (`import requests` then `from os import path as requests` warns about requests) | RAN |
| 5b | stdlib judged by importer's Python | Unchanged: `msvcrt`, `tkinter` count as available. Documented in README | RAN |
| 6 | Rebinding by import / for / tuple target / `+=`; `@dataclass(init=False)` | All now refuse with "the name is reassigned after the class" / "a dataclass with init=False has no constructor". Still not read: `field(**{"init": False})`, `field(init=bool(0))` (fields listed as inputs), contrived | RAN (`/tmp/m9v2/cls.py`) |
| 7 | Pydantic warning with no saved tool | Gone (pydantic is an ordinary library; a pin warning appears only for a saved tool; none when every tool was runtime-bound) | RAN |
| 8 | Empty default package set refuses normal pinned tools | Replaced by the server's pins (see next section) | RAN, SOURCE |

Importer versus real sandbox, 21 layouts (`/tmp/m9v3/cases.py`): src and non-src absolute imports, sibling bare imports in a subfolder, `tools.b` dotted, deep packages, namespace folders, library-named folders, helper that reaches into `src/`, relative chains. Importer and sandbox agree on all but one: `p/a.py` doing `from ..b import g` with `b.py` at the top (bug 2).

## The new package policy, attacked

How it works (SOURCE `packages.py`, `analyzer.py::_runtime_reasons`, `_pin_warnings`, `app/.../python.ts`): the app sends the server's `requirements` with every Python import on both routes (file upload and repo URL). The importer maps each pin to an import name and adds `IMPORTER_AVAILABLE_PACKAGES`. Then three outcomes: runtime-bound (injected context without default, missing uploaded or relative module, agent framework that is not available), saved with a pin warning (any other unavailable library), saved clean and listed in `runnable`.

Pin mapping (RAN `pins.py`, `verd.py`):

- Correct: `PyYAML==6.0` and `PyYAML[extra]==6` make `yaml` available; `Pillow` to `PIL` (including `PIL.Image`), `scikit-learn`/`Scikit-Learn`/`scikit_learn` to `sklearn`, `python-dateutil` to `dateutil`, `opencv-python-headless` to `cv2`, `beautifulsoup4` to `bs4`, `NumPy==1.2` to `numpy`, `typing-extensions` to `typing_extensions`, `python-jose[cryptography]`, `ruamel.yaml`, `PyMuPDF`, `torch==2.0+cpu`, `numpy;python_version<"3.9"`, `numpy @ https://...`, trailing comment, tab and CR.
- Ignored on purpose (SOURCE): `-r file`, `--option`, `-e`, lines starting `git+`, comment lines. Consequence: a library installed only through `-r base.txt` or a bare `git+https://...#egg=numpy` still shows "must be pinned" (a false warning, tool saved, not marked runnable). An agent framework installed that way (`git+https://.../penguiflow.git`) stays runtime-bound. Low.
- Missing in the mapping: `pyzmq` (imported as `zmq`) gives a false pin warning. Any pip name that differs from its import name and is not in the 40-entry table behaves this way (warning only; the user can add the import name through `IMPORTER_AVAILABLE_PACKAGES`). Low.
- Odd lines: `https://x/numpy.whl` yields the name `https` (harmless); `numpy,pandas` on one line yields only numpy; `protobuf` or any `google-cloud-*` pin makes every `google.*` import available. Harmless.
- Matching ignores case, so `import Numpy` counts as pinned `numpy` (fails on Linux; contrived).
- Request limits: the importer rejects a null list, more than 100 lines, a line over 300 characters, and non-strings with a 400. The app instead silently drops lines over 300 characters and everything after line 100, so a server with a long requirements list gets false pin warnings (and, for an agent framework pinned past line 100, a false refusal). Low.
- Hostile pin lines (control characters, 280 spaces, nested-regex-looking text, Unicode lookalikes): no hang, correct or harmless results (RAN `api.py`).

The three verdicts (RAN `verd.py`, `more.py`):

- Runtime-bound: `ctx: ToolContext` with no default stays refused even when `penguiflow` is pinned. With a default and `penguiflow` pinned it is saved and runnable; with a default and not pinned it is refused for the framework. `langchain_core`, `langgraph`, `crewai`, `autogen_agentchat`, `pydantic_ai`, `agentiv`, `agentiv_common`, `penguiflow_a2a`, `langchain_openai`, `llama_index.core` are refused when not pinned, and available when pinned (`langchain-core` pin works). A missing relative module is refused even if every library is pinned.
- Save with warning: `numpy`, `openai`, `anthropic`, `mcp`, `litellm`, `fastmcp`, `smolagents`, `semantic_kernel`, `haystack`, `dspy`, `langsmith` (not on the framework list). Pinning clears it and the tool is listed in `runnable`.
- Saved clean: standard library, uploaded files, pinned libraries.
- Prefix rule false positive: any library named `agents_*`, `autogen_*`, `crewai_*` etc. matches (`import agents_utils` not uploaded is called "an agent framework"). Low (bug 5).
- The helper chain carries the verdict: a helper importing `penguiflow` makes every function that imports it runtime-bound; a helper importing `numpy` gives the pin warning to both functions (RAN).
- Reports: "no missing imports found" lists only saved tools with no import warning (RAN, `a.py::f` clean, `b.py::f` with numpy goes to warnings). 3000 lazy-import functions: 9000 warnings in 0.13 s; a 400-file import chain 2.1 s; a 60-by-60 dense import graph 0.1 s (RAN `perf.py`).

## D2: the real folder (RAN, read-only)

Path `/Users/rishikesh.yadav/Desktop/lgads/agents/ai-campaign-performance/src/campaign_performance_agent/tools` plus `models.py`, 25 files, package layout and flat layout, each with no pins and with the project's own pins (`penguiflow==3.12.0`, `pydantic`, `httpx`, `litellm`, ... from its `pyproject.toml`).

- 22 of 22 `@tool` functions are in `runtime_bound` with real input schemas (22 of 22 with `args` properties; `aggregate_report` shows `group_by`, `metrics`, nested `filters` with required `field` and `op`, `limit`). 22 of 22 carry the reason "takes the injected context 'ctx: ToolContext'". 0 of the 22 are saved as definitions. 33 runtime-bound in all (22 tools, 11 helpers).
- The 22 schemas are byte-identical across the four runs (layout and pins do not change them). Pinning `penguiflow` does not rescue them (they still take `ctx` without a default).
- The skipped text for each starts "needs a runtime: ..." and ends "Use it through the service that runs it, for example by importing that service's MCP server".
- One function is saved in both layouts: `metrics_for_question`, with the warning "imports 'campaign_performance_agent', which must be pinned in the server's requirements to run" (it is not in `runnable`). That advice is wrong for a first-party package that was not uploaded (the handoff admits it cannot tell these apart). The function would fail in the sandbox. It is flagged, not offered as clean.
- Nothing executed (SOURCE: no `exec`/`eval`/`import_module` in the reader; RAN: no side-effect marker).

## D3 and D4

- D3 (RAN end to end, importer plus sandbox): a dataclass `Order` with `Sequence[Item]`, a default Enum, a NamedTuple and a TypedDict, in a separate `models.py`, at the top and inside `pkg/` with a relative import. Schema has the three inputs required; the sandbox returned `{'n': 3, 'c': 'blue', 'p': 3, 'td': 5, 'first': 'Item'}` (elements are real `Item` objects). Both layouts.
- D4 (RAN `hostile.py`): 50,000 fields (refused, 0.2 s), 20,000-class chain (0.2 s), a billion-laughs fan-out of 30 levels (refused, 0.1 s), self-referential model (described, 0.0 s), a class body that writes a file, a metaclass `__new__` that writes a file and `eval("object")` as a base: the marker file was not created. Plus the pytest hostile and class suites (all pass).

## D5: regression against M2 and M7

- M2, M7 vitest files and the importer suite pass (above).
- Corpus diff old M2 importer (`/tmp/m9v/old.json`, commit `b7d000a`) versus now, 250 single files (repo fixtures, stdlib modules, campaign agent top-level modules): 0 changed definitions, 5 gained, 62 lost (attempt 2: 70 lost). Every lost function names a certain reason (relative or uploaded import not in the upload for most, `penguiflow` for three). Files with ordinary third-party imports (pandas and the like) are saved again, now with a pin warning, as in M2.
- 0-of-22 starting point: the old importer made 0 of the 22; now 22 of 22 are described and none is offered as ready.

## Bugs (exact repros in `/tmp/m9v3/`)

1. D1, low-medium: a star import of a library is invisible. Upload `a.py` = `from requests import *` plus `def run(x: int) -> int: return x`. Importer: saved, listed as "no missing imports found". Sandbox: `ModuleNotFoundError: No module named 'requests'`. (`low.py`, `sb_star.py`; same hole for `from numpy import *`.)
2. D1, low-medium: a relative import that climbs above the top package. Upload `p/a.py` = `from ..b import g` + a function, and `b.py` at the top. Importer: saved, runnable. Sandbox: `ImportError: attempted relative import beyond top-level package`. (`more.py` "rel above top pkg", `sb_cases.py` `rel_above`.)
3. D1, low (wording/coverage): `from importlib import import_module as im; im("numpy")` and `eval("__import__('numpy')")` are not detected (runnable). Lazy imports inside a helper the function calls are only warned on the helper. Contrived or documented.
4. Policy, low: pins given as `-r file`, bare `git+...` URLs and `-e` lines are ignored, and the pip-to-import table is short (`pyzmq` missing), so a correctly installed library gets "must be pinned" and is not marked runnable. The app also silently drops pin lines beyond 100 or over 300 characters. All false warnings; the one real consequence is an agent framework pinned that way staying refused.
5. Policy, low: the agent-framework prefix rule treats `agents_utils`-style names as frameworks, and a first-party package that was not uploaded (`campaign_performance_agent`, or `pkg` reached from a helper in a `src/` layout) gets the advice "must be pinned" when pinning cannot fix it.
6. D3, low: `field(**{"init": False})` and `field(init=bool(0))` still list the field as an input. Stdlib judged by the importer's Python (`msvcrt`, `tkinter` pass).
7. Report, cosmetic: the report has no per-tool field; verdicts are warning strings only (the handoff admits it).

## What would make D1 strict

Treat a star import like a plain import in the library check (bug 1) and count the number of leading dots against the folder depth of the importing file (bug 2). Both are local changes in `classes.py` import collection. Not required for sign-off under the spec's "advice" reading.

## Not checked

- The real Linux sandbox (bubblewrap/gVisor); only the macOS Seatbelt dev backend.
- A pinned package actually installed and imported in the sandbox (no network here); the pin to import-name mapping was checked in the importer only. The sandbox's own handling of pins (M5) is unchanged and was not re-tested.
- The running Next.js app over HTTP against the real importer; I used the importer's FastAPI app through `TestClient` and the app's vitest with recorded answers. That `server.requirements` really reaches the importer on both routes was read in the route files, not run.
- Real model suggestions with the new reasons (`m7-real-model.test.ts` needs a key).
- The gateway enforcing the schema on class arguments.
- A Python version difference between the importer and the sandbox.

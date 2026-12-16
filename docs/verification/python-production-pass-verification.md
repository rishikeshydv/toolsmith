# Python production-grade pass: independent verification

Commit under test: `1bdc0f6`. Baseline for the "old" runs: `1bdc0f6^` (extracted with `git archive` into a scratch folder outside the repo, so old and new ran side by side in the same venv with `sys.path` pointing at one or the other). I also read the older `fd6ee4f..1bdc0f6` diff, but that range includes the earlier M8-M9 commits, so the baseline for equivalence is `1bdc0f6^`.

Verdict: no regression found. Every difference observed is one of the documented changes, plus two small things worth knowing (listed under "Observations").

## Verdict per hunk group

| Group | Verdict |
|---|---|
| sandbox `runner.run` split into `_stage` / `_execute` / `_interpret` / `_result` / `_failure` | Equivalent, plus one intended improvement (interrupt cleanup, below) |
| `threading.Event` replacing `cut=[False]` | Equivalent (`truncated.set()` / `is_set()`), checked at the exact cap, cap+1 and both streams |
| New `finally` kill, wait, join, pipe close order | Equivalent on every path I could drive; strictly better on KeyboardInterrupt |
| `Popen` failure still closes `pass_fds` | Equivalent (100 runs with a bad argv: 0 fd growth, no leftover dirs) |
| `isolation._seccomp_fd` descriptor handling | Equivalent, plus closes the fd if `lseek`/`set_inheritable` fails |
| `seccomp_program('')` raises | Changed intentionally (confirmed: `''` raises `SandboxUnavailableError`, `None` still detects the machine, `arm64` -> aarch64 unchanged, `amd64` / `riscv` still refused) |
| `backend or detect()` / `machine or ...` -> `is None` | Changed intentionally (only `''` differs for `machine`; `backend` objects were never falsy) |
| harness `assert callable` -> `TypeError('not a callable: 5')` | Changed intentionally (confirmed, in-process and through the seatbelt sandbox) |
| harness `assert inspect.isawaitable` removed in `_await` | Equivalent: the only caller (`_call`) already tests `inspect.isawaitable(value)` before calling it |
| harness `_coerce` sequence/mapping tuples | Not part of this pass (already in `1bdc0f6^`); 19 hint shapes give identical output old vs new |
| api: `_Pin` 300-char cap, `default_factory` defaults, `is None` | Changed intentionally (see observation 2 for `/v1/build`) |
| api semaphore release | Equivalent: that block is untouched. 120 mixed requests on 40 threads (ok, timeout, 400, tool error), then 8 simultaneous requests all got 200, so no slot leaked |
| deps.py (f-string, `encoding='utf-8'`) | Equivalent |
| importer analyzer: `_param_schema`, `_pick_candidates`, `defined = set(last_index)`, `table is not None`, loop rewrites | Equivalent (byte-identical output, below) |
| importer classes: static methods -> module functions, `_assigned_names`, `_read_field_call`, `_read_value` | Equivalent (byte-identical output, below) |
| `_annotation_names` catches ValueError / RecursionError / MemoryError | Changed intentionally. Old crashed on `'-'*200000+'1'`, `'not '*100000+'x'` (MemoryError) and `'a'+'.a'*200000`, a 200000-term sum (RecursionError); new returns `[]` |
| importer `isolated.py` messages on `BusyError` / `TooHeavyError` | Equivalent: the API catches the types and never prints the message |
| importer `repo.py` (`with extracted:`, `_NoRedirect`) | Equivalent (ok, bad UTF-8, BOM, over-size, too many files, traversal: identical old vs new) |
| export bundle `template-source.ts` | `HARNESS_PY` equals the current `harness.py`; the whole file equals what `scripts/build-export-template.mjs` generates (see "How" for the path-comment caveat) |

## What I ran

- `SANDBOX_ALLOW_DEV_MACOS=1 uv --directory sandbox run pytest`: 80 passed, 6 skipped on 4 of 5 runs. One run failed `test_M4_D4_a_folder_the_tool_made_unremovable_is_still_cleaned_up` (see observation 1). `uv --directory importer-python run pytest`: 313 passed.
- Sandbox, real seatbelt backend, old vs new on 24 cases (`scen.py`): normal, infinite loop, sleep, 60 MB output, output of exactly the cap (65536), cap+1, both streams at the cap, stdin read, tool closing fd 1 and 2, `SystemExit`, `os._exit`, SIGSEGV, exceptions, non-JSON return, invalid UTF-8 output, async function, async busy loop, 4 GB allocation, 50 MB file write, fork attempts. Output diffed after stripping timings: the only difference is the documented `AssertionError` -> `TypeError: not a callable` for `run = 5`. Fork is denied by seatbelt (`PermissionError`) in both.
- Leaks, real backend: 200+ runs mixing success, timeout, tool error and fork attempts: open descriptors 4 -> 4, no child processes, no leftover `toolsmith-run-*` folders.
- Unconfined passthrough backend, old vs new (`scen2.py`; seatbelt blocks fork, so I used a backend that adds no confinement and ran only harmless sleeping children): a grandchild sharing the pipes, a grandchild on `/dev/null`, and a grandchild in its own session that keeps the pipe open. First two: tool and grandchild killed, run returns at the timeout. Third: identical in old and new, because the escaped child is outside the process group. The run takes about 5 s (two 2 s reader joins) and 2 descriptors stay open until the child exits. Also 100 runs each with 3 extra `pass_fds`, with an unstartable argv, and with a `wrap` that raises: 0 fd growth, 0 leftover folders. 200 mixed runs: 0 fd growth, 0 children, 1 thread.
- Interrupts (`scen3.py`, tool plus grandchild, parent signalled mid-run): SIGINT: old left the tool and the grandchild running (both still alive); new kills and reaps both and removes the folder (improvement). SIGTERM: identical in old and new: the runner process dies, the tool and grandchild stay alive and the scratch folder stays (nothing handles SIGTERM, before or after).
- API through `TestClient` (`scen4.py`), old vs new: 301-char requirement, 300-char padded requirement, 60 requirements, error paths, 120 concurrent mixed requests, slot release check. Codes identical except observation 2.
- Importer, old vs new, `analyze()` JSON (`imp_cmp.py`), 26 inputs: `fixtures/python`, `fixtures/python-packages`, the real `campaign_performance_agent/tools` folder (with and without requirements), the whole `ai-campaign-performance/src` tree (154 definitions, 2109 skipped), and hostile inputs (1k and 100k nested string annotations, 300 real nested `list[`, NUL in an annotation and in source, a 3 MB annotation, class graphs that expand exponentially at 5x5, 30x8 and 200x3, a 5000-field dataclass, 1500 functions, 300 files, `__all__` with duplicates, `+=` and `.append`, dataclass `init=False`, TypedDict `total=False`, Field with `**`, self and mutual references, rebinding, aliases, star and relative imports, injected-type aliases). Output files compared with `cmp`: byte-identical (6.5 MB).
- Importer through its real HTTP API, which uses the spawned child process (`imp_api2.py`): 9 requests including long requirement, NUL, syntax error, deep nesting and duplicate paths: identical bodies. 40 analyses: 0 fd growth, no leftover children.
- Harness `_coerce` (`scen5.py`): `list`, `Sequence`, `Iterable`, `Collection`, `MutableSequence`, `set`, `frozenset`, `abc.Set`, `abc.MutableSet`, `dict`, `Mapping`, `MutableMapping`, tuple, optional, strings given as sequences: identical old and new.
- Exported template: regenerated through `build-export-template.mjs`'s `generated()` and compared to the committed file.

## Observations

1. Flaky test, not a regression. `test_M4_D4_a_folder_the_tool_made_unremovable_is_still_cleaned_up` computes `after - before` over a glob of the shared system temp dir. It failed once with one `toolsmith-run-*` folder in the difference, then passed 4 times in a row, and the temp dir was empty afterwards. Other sessions were active on this machine, and any concurrent sandbox run in the same temp dir makes it fail. The test is unchanged by the pass.
2. `POST /v1/build` with a requirement over 300 characters now returns `invalid_input` (pydantic length check) instead of `invalid_requirements`. This matches the documented change (over-long string gets 400 `invalid_input`), but note the code differs from other bad pins on the same endpoint. The only app reference to `invalid_requirements` is `app/src/server/publish-service.ts`; I did not check whether that path can pass a 301+ character string through.
3. Behaviour that predates the pass and is unchanged: `_kill` runs `killpg` on a pid after it has been reaped (in both old and new), so a reused pid could be signalled in theory. A tool that starts a child in a new session and keeps the pipe open still escapes the kill (see above). RLIMIT_AS is not enforced on macOS: a 4 GB allocation succeeds in both versions.

## Could not check

- The Linux bubblewrap and seccomp backend. I could only exercise `seccomp_program` and `_seccomp_fd`/`wrap` as pure functions on macOS (a fake `bwrap` path with 50 runs: 0 fd growth). Real namespace and seccomp enforcement, and fork-bomb behaviour under RLIMIT_NPROC on Linux, were not run.
- Python 3.11 / 3.12. Everything ran on 3.13, where a NUL byte in `ast.parse` is a `SyntaxError`; the added `ValueError` catch matters only on older versions.
- Behaviour of the importer child under real memory pressure (3 GB cap) or the 20 s wall limit: none of my inputs approached them, so the new exception messages in `isolated.py` were only read, not triggered.
- Windows, and the wider app test suite (TypeScript side).

## How

Scratch scripts and outputs are in `/Users/rishikesh.yadav/.claude/jobs/verify/` (outside the repo). No source or test in the repo was modified, nothing was committed or pushed. The template check had to ignore one difference that was my own doing: running `generated()` from the repo root instead of `app/` changes two path comments (`app/src/server/scrub.ts` vs `src/server/scrub.ts`); after normalizing those, the files are byte-identical. I also created one scratch script with a shell heredoc by mistake (against the stated rule); it only wrote a file under the scratch folder.

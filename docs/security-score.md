<p align="center">
  <img src="assets/mascot.png" alt="Toolsmith mascot: a smiling border collie holding a checklist" width="140">
</p>

# Security score v1

A 0–100 score and an A–F grade for each server, from the checks of the [SlowMist MCP Security Checklist](https://github.com/slowmist/MCP-Security-Checklist) that can be tested automatically from what a server contains. It is shown on the server page while building (`GET /api/v1/servers/<id>/security-score`) and every lost point names its checklist item, links to its section and says how to fix it.

Checklist read on 2026-12-11 (the "MCP Server (MCP Plugin) Security" part: 57 items; the client, host, multi-MCP and cryptocurrency parts are about other components and are not scored).

## How the score is computed

- Each check is worth its checklist priority: **High = 3, Medium = 2** (Low items are not scored).
- Each check looks at *units*: for example every input of every tool, every Python file, every access key. The share of units that pass is the check's result.
- The score is the weighted share of passing units over the checks that **apply to this server** (a check with nothing to look at, such as the Python checks for a REST-only server, is left out rather than counted as a pass). It is rounded to one decimal.
- Grade: **A** 90 and up, **B** 80, **C** 70, **D** 60, **F** below 60. A server with no tools has no score yet (whatever else it has, such as access keys).
- Every failing unit is one finding, with the points it costs (so the findings add up to the points lost, within rounding). Findings are listed largest first.
- The score is a pure function of the server's current tools, files, pinned packages and access keys (`app/src/shared/security-score.ts`), so it is the same on every request and moves when anything it looks at changes.

## Checks that are scored (8)

| Check id | Checklist item (section, priority) | Weight | Unit | Fails when | Fix shown |
| --- | --- | --- | --- | --- | --- |
| `input-validation` | Input Validation (Tools Security, High) | 3 | each input of each tool | the input accepts any value of its type: text without `maxLength`, `pattern`, `enum` or `const` (`format` alone does not count, because neither Toolsmith's playground nor an export checks formats); a number without both bounds; a list without `maxItems`; an object without listed properties and `additionalProperties: false` | what to add to the input schema |
| `credential-management` | Credential Management (Server Authentication & Authorization, High) | 3 | each tool definition and each file | it contains something shaped like a credential (cloud, GitHub, Slack, OpenAI/Anthropic-style keys, private keys, JWTs, `Bearer …`, `password = "…"`) | remove it; use the vault |
| `sensitive-data-identification` | Sensitive Data Identification (Data Security & Privacy, High) | 3 | each input of each tool | the input is named like a secret (`password`, `token`, `api_key`, `authorization`, `private_key`, `credential`, …), so the credential would pass through the model | use the vault credential instead |
| `external-service-authentication` | External Service Authentication (Server Authentication & Authorization, High) | 3 | each REST tool and each MCP tool | its base URL (for an MCP tool, the upstream address) is plain `http` to a host that is not loopback (it says if a credential is sent that way) | switch to https |
| `secure-coding-practices` | Secure Coding Practices (Tools Security, High) | 3 | each Python file | it calls `eval`, `exec`, `os.system`/`popen`, `subprocess`, `pickle.load`, `marshal.load`, `__import__` or `ctypes` (a line that starts with `#` is ignored; a trailing comment, a docstring or a string that mentions the call is not) | use a plain call or a library |
| `tool-behavior-constraints` | Tool Behavior Constraints (Tools Security, High) | 3 | each input named `path`, `file`, `filename`, `dir`, `url`, `uri`, `host`, `endpoint`, `command`, `cmd`, `shell`, `script`, `code`, `expression` or `sql` | it has no `enum`, `const` or `pattern`, so the model may point the tool anywhere | restrict it |
| `dependency-management` | Dependency Management (Supply Chain Security, High) | 3 | each third-party module a Python file imports | no exact pin for it (`name==1.2.3`) is listed under the server's Python packages (standard-library and uploaded modules are excluded; a small table maps import names such as `yaml` to `pyyaml`) | add the pin |
| `api-key-rotation` | API Key Rotation (Server Authentication & Authorization, Medium) | 2 | each active access key | it is more than 90 days old | create a new key, revoke the old one |

The Python checks look only at files that the server's tools use (the file of each Python tool, then every uploaded file whose module name is a word on an import statement or inside a quoted string of a used file, followed all the way down; a folder's whole content when a used file names the folder in a quoted string, or calls something that looks in folders (`glob`, `listdir`, `iterdir`, `iter_modules`, `__path__`; `rglob`, `walk`, `walk_packages`, `glob(..., recursive=True)` and a `**` pattern also look below) and names the folder, or has no name for it (then the files next to it), and the `__init__.py` of each of the nearest 24 folder levels above a used file (a folder named in a string is likewise found only within the first 24 folder levels of its path; a plugin deeper than that is not scored and not exported; `scandir` is also treated as looking in folders, and any `**`, even `2 ** 3`, counts as looking below; the score and the export take the extra files, and on a server over the sandbox's limits a live call may then be refused, see below); the rule is deliberately generous, because missing a file would ship an export that cannot run): a file left over from a removed tool is not scored, not exported, and can be replaced by importing a corrected version.

An export contains only these used files too, so a file that a tool loads by a name built from pieces (`"hel" + "per"`) can be missing from an export (and is not scored); a name alone on a line inside a triple-quoted string is not seen either; the export's README says so. A leftover file is replaceable only when no used file names it: removing the tools that name it, or the lines that name it, makes it replaceable. The rule reads each used file once; on a maximal server (10 MB of code, 5,000 files, 20,000 tools) scoring and exporting still take a few seconds on the app's single thread, a limit until the hardening phase (P1) moves such work off it.

Known limits of these checks: they are pattern and structure checks, not a full analysis (nested input properties are not looked into; `127.evil.example` is treated as a loopback host; `asyncio.create_subprocess_*` is not recognised; a `password = "…"` inside a tool's description is not looked for; some `$ref`/`allOf` inputs may be flagged although they are limited; a credential split over two strings, a call hidden behind an alias, or an import name that differs from its package name and is not in the small table will be missed or flagged wrongly); `credential-management` can only see definitions and Python files; the stdlib list is Python 3.13's.

## Items the platform provides (not scored)

These are properties of Toolsmith itself, the same for every server, so scoring them would add the same number to every score. They are listed so nobody mistakes "not scored" for "missing". Each says exactly what is provided, and where it is tested; where only part of an item is provided, that is said.

| Checklist item | What Toolsmith provides (and what it does not) | Where it is tested |
| --- | --- | --- |
| Tool Isolation; Isolation Environment (High) | Python tools run in a separate process confined by the operating system (macOS Seatbelt for development, Linux bubblewrap with no capabilities, no network, no host files, an empty environment). Not provided: gVisor or a container around the worker (production plan); an exported project's Python tools are **not** confined | M4-D4, M5 |
| Credential Management, storage part (High) | AES-256-GCM vault; credentials are never in definitions, logs, API answers, traces or exports; the scored check covers what a *user* writes into a definition or file | M1, M3, M6-D2 |
| Data Encryption (High) | **Partly:** credentials are encrypted at rest (vault). Other stored data (tool definitions, chats, files) is not encrypted by Toolsmith, and encryption in transit is a deployment matter (TLS in front of the app and the gateway) | M1 |
| Data Isolation; Data Access Control (High) | workspace membership scopes every read; another workspace's server gets the same answer as one that does not exist | M1 |
| Access Control (High) | **Partly:** per-server access keys that open only their own server; workspace membership. Not provided: role-based access control (every member of a workspace can do everything in it) | M1, M5-D3, M5-D5 |
| Resource Access Control; Isolation Between MCP Instances (High) | one gateway answer never reaches another server's tools or secrets; each server's keys are its own | M5-D5 |
| Resource Limits, as in "limit usage so a malfunctioning model cannot loop" (Medium; the item appears under Deployment & Runtime Security) | time, output-size and memory limits on every tool call; per-account limits on imports and validation | M2, M3, M4 |
| Error Handling (Medium) | credentials are scrubbed from upstream answers and errors | M3 |

The three checklist names that appear twice in the checklist (Input Validation under API Security and under Tools Security; Resource Access Control and Resource Limits under Resources Security and elsewhere) are each treated as one item here; the **Resources Security** items (resource access control, limits, templates, labels) are about MCP *resources*, which a Toolsmith server does not serve (tools only), so they are not applicable and not counted as provided.

## Items not covered in v1, and why

| Checklist item | Why not |
| --- | --- |
| API Rate Limiting; Detailed Logging; Security Event Alerts; Anomaly Detection; Centralized Log Management; Log Integrity; Audit Capability; Background Activity Monitoring | need running infrastructure and are Phase 2 (P1/P2); nothing a server's contents can show |
| Integrity Verification Mechanisms; Remote Validation; Secure Boot; Package Integrity (hashes) | need signing and attestation of builds; exports are not signed in the MVP |
| Container Security; Least Privilege; Lifecycle Management; Shutdown Cleanup; Health Check Mechanism; Activity Restrictions | properties of how a server is deployed, which the MVP does not do for the user (the exported `Dockerfile` runs as a non-root user, but the score cannot see how it is run) |
| Service Identity Authentication; Environment Variable Security (Medium) | the exported project reads credentials from the environment and never logs them, but nothing in a server's contents can show it |
| Data Minimization; Output Encoding; Tool Permission Control; Tool Permission Separation; Namespace Isolation; Third-party Interface Response Security; Data Validation | need a judgement about what a tool *should* do; planned with the policy engine (P2) |
| Code Obfuscation & Hardening (Low); Cross-platform Compatibility Testing; Platform-specific Risk Assessment; Client-specific Handling; Source Verification; Secure Build; System Resource Isolation | not testable from a server's contents, or Low priority |

A server may hold at most 5,000 Python files (a size limit counts bytes, not files, and hundreds of thousands of tiny files made every pass over a server slow); a larger import is refused with a clear message.

Size limits of one server, the same for every way of adding to it (import, copy, create a tool, save or revert a version): 5,000 Python files, 20,000 tools, 12 MB of tool definitions (all versions), and 10 MB of Python files (the sandbox takes a server's files in one piece, at most 10 MB per call). A server keeps its newest 20 published versions (older ones are dropped when a new one is published, so rollback reaches those 20). The workspace library lists at most 2,000 tools and stops earlier when their definitions add up to 16 MB. A change that would go over is refused with `server_too_large` and keeps nothing. On a server at the limits, scoring and export take a few seconds (3.0 s and 3.6 s for 20,000 tools in 5,000 files, measured in verification M6-10 when files could still reach 100 MB; files are now at most 10 MB, so it is faster).

A Python call sends the sandbox every file of the server when they fit what it accepts in one call (200 files, 10 MB). A larger server sends only the files the called tool can load (the rule above), so a tool that picks a module by a name built at run time can fail there while it works in an export (which holds the files of all tools); a tool whose files still exceed 200 files or 10 MB, for example one that walks folders on a server of more than 200 files, is refused with the message `too_many_files`. The library cut at 16 MB shows the first tools by server name and says nothing about the rest.

Live calls and exports hold different sets of files, on purpose. A live call (server up to 200 files and 10 MB) can load any file of the server; an export holds only the used files, so that a file left over from a removed tool, which the score never read, is never shipped. Two consequences, both known: (1) a tool that loads a module nothing names (a dispatcher that gets the module name from its caller, or a package that finds its own sub-packages by scanning) works live and not in an export; (2) a file of the server named like a standard-library module (`email.py`, `random.py`, `numbers.py`) that no tool uses hides that module in a live call, exactly as it does for plain Python run in that folder, and works in an export that leaves the file out. A stored file cannot be removed or renamed on a server (importing a renamed copy or an emptied file leaves the old one in place), so the way out is to import the files again into a new server with the file renamed (a new server has new tool ids, versions, access keys and endpoint address), or, when the file is wanted, to name it in the tool's file as plain text so the export holds it too (on an existing server this is refused with `file_changed` while a tool uses the file: remove the tool and import it again, which gives it a new id). "The sandbox takes a server's files in one piece" holds up to 200 files and 10 MB; a larger server sends only the called tool's used files, see above.


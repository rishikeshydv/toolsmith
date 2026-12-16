# Spec: importer readiness (M9)

Status: ready for agent, with two small decisions still open (listed under Further Notes; the spec states the recommended answer for each). Source: the M9 plan and an importer run over the campaign agent's tools folder. Terms are in the project glossary.

## Problem Statement

A person imports Python files that define real tools, for example the 22 `@tool` functions of a team's campaign agent. The importer turns none of them into tools and says only "parameter 'args' has an unsupported type (AggregateReportInput)". That sentence hides three different facts. First, the parameter is a class the team defined (a Pydantic model in another file), and the importer does not read classes, so the real input fields are never discovered. Second, every function also takes a framework context object (`ctx: ToolContext`) that a caller can never supply. Third, the function bodies use the agent's own session, repository and database, so even a perfect description could not run in Toolsmith's sandbox, which has no network and none of the team's packages. The person cannot tell what to fix, and cannot tell that the real answer is to use the tool through the service that owns it.

## Solution

The importer reads what it can read and says what is true. It resolves class types used as parameters, across the uploaded files, into real input schemas. It recognizes framework context parameters and leaves them out of the input schema. For every function it states whether the function can run in the sandbox or needs a runtime, with a plain reason, and when a runtime is needed it points to the upstream route (importing the service's MCP server). A self-contained function whose parameter is a model class now imports and runs. All of this is done by parsing; no code is executed.

## User Stories

1. As a developer, I want a function whose parameter is a Pydantic model to import with that model's fields as its inputs, so that I don't have to flatten the model by hand.
2. As a developer, I want dataclass parameters read the same way, so that plain dataclasses work.
3. As a developer, I want TypedDict, NamedTuple and Enum parameters read too, so that the common ways of describing structured input are covered.
4. As a developer, I want nested models (a model with a list of other models) to become nested schemas, so that the full input is described.
5. As a developer, I want field defaults, default factories and required fields to be reflected in the schema, so that agents know what they must supply.
6. As a developer, I want optional fields and unions to be mapped the way they are for ordinary parameters, so that the behavior is consistent.
7. As a developer, I want a class defined in another uploaded file to be found through the imports (including relative imports), so that real packages work.
8. As a developer, I want annotations written as strings (from `__future__` annotations) to be resolved, so that modern code works.
9. As a developer, I want a class that is not in the upload to leave the function skipped with a reason that names the missing file, so that I know what to add.
10. As a developer, I want two classes with the same name in different files to be told apart by how they are imported, so that the wrong one is never used.
11. As a developer, I want a framework context parameter such as `ctx: ToolContext` left out of the input schema, so that agents are not asked for something they cannot give.
12. As a developer, I want to configure which type names count as injected context, so that other frameworks are covered.
13. As a developer, I want the report to say, for each function, whether it can run in the sandbox, so that I know before I publish.
14. As a developer, I want the reason in plain words (needs an injected context, imports a module that was not uploaded, imports a package the sandbox lacks, reaches a database or the network), so that I can act on it.
15. As a developer, I want a function that needs a runtime never to be presented as a working tool, so that I don't publish something that fails on its first call.
16. As a developer, I want the report to name the upstream route (import the service's MCP server) for functions that need a runtime, so that I know the way forward.
17. As a platform engineer, I want a self-contained function with a model parameter to run correctly in the sandbox, so that the schema I import matches how it is called.
18. As a security-minded owner, I want classes read without being imported or executed, so that importing a repo can never run its code.
19. As a security-minded owner, I want a hostile class (huge, recursive, with dynamic bases or side effects in its body) to be handled without hanging the importer or running anything, so that an upload cannot harm the service.
20. As a developer, I want self-referential models to be cut off cleanly with a note, so that recursion does not break the import.
21. As a developer, I want the existing import results for ordinary typed functions to stay exactly as they are, so that nothing I rely on changes.
22. As a developer, I want the M7 suggestion step to keep working and to use the better schemas, so that suggested tools are more accurate.
23. As an independent verifier, I want to run the importer over the real campaign agent folder and see 22 schemas and 22 "needs a runtime" verdicts, so that I can check the claim against a real codebase.
24. As an independent verifier, I want attack inputs for every class kind, so that I can try to break the reader.

## Implementation Decisions

- Resolution is a symbol table over the uploaded files: each file's top-level classes and imports, resolved by module path, including relative imports and aliases. Nothing is imported or executed; class bodies are read as syntax only.
- Supported class kinds: Pydantic models (fields, defaults, default factories, field metadata that carries a default), dataclasses, TypedDicts (including whether all keys are required), NamedTuples and Enums. Field annotations pass through the existing type mapping, so nested models, lists of models and optional models work.
- Depth and size are bounded: recursion is cut at a depth limit with a note in the report, and a class with an excessive number of fields is treated as too large and skipped with a reason. The importer's existing limits on functions, bytes and CPU time in its isolated child still apply.
- Injected parameters are identified by type name from a configurable list (the framework's context type first). A parameter is left out of the input schema and recorded as injected in the tool's information; if a function has an injected parameter, that fact feeds the readiness verdict.
- Readiness is a static, conservative check with these inputs: an injected parameter, an import of a module that is neither uploaded, part of the standard library, nor in the sandbox's allowed set, and the use of known network or database client modules. The verdict is advice shown in the report; the sandbox remains the authority at run time.
- A function that needs a runtime is not saved as a tool that looks runnable. The recommended behavior is that it is reported (with its schema, so the upstream route and the documentation can use it) and not created; the alternative of saving it marked "needs a runtime" and blocked from running and publishing is the second open decision.
- The report wording changes from a bare type error to the specific reason, and for runtime-bound functions names the upstream route.
- The importer's answer gains the resolved schema and the verdict for functions it did not turn into tools, in the same shape the suggestion step already receives.
- The skip rules for private names, names not listed in the export list, methods and nested functions are unchanged.

## Testing Decisions

- A good test sends source files in and checks only the importer's answer: the definitions, the input schemas, the skipped list with its reasons, and the verdicts. It never asserts how the symbol table is built.
- There is one seam: the importer's analysis of uploaded files (the importer's own request, which the app calls). The app's import request needs a small test that the new fields pass through and the report reads well, but behavior is decided at the importer.
- Behaviors to cover: each class kind with fields, defaults, required and optional; nested and list-of-model fields; classes in another uploaded file via absolute and relative imports and aliases; string annotations and `TYPE_CHECKING` imports; a missing class; two same-named classes; injected context parameters left out and listed; each readiness reason; the report wording; unchanged results for ordinary functions; hostile classes (self-referential, thousands of levels deep, tens of thousands of fields, dynamic bases, a body that would run code, a class under a condition) with no hang and no execution.
- Sandbox behavior: a self-contained function with a model parameter, imported and then run in the sandbox, returns the right result.
- The real campaign agent folder is a verifier check, not a unit test, because it lives outside this repository; a trimmed copy of its shape (a model in another file, a context parameter, a body using runtime objects) is a fixture.
- Prior art: the importer's analyzer tests, its API tests, and the candidate tests added for M7.

## Out of Scope

- Running a function's code to discover its behavior, or importing the user's packages.
- Making a runtime-bound function run inside Toolsmith. The route for those is the upstream (M8).
- Reading framework tool decorators or catalogs as a source of descriptions.
- Support for models defined in packages that are not uploaded.
- Pydantic validators, computed fields and custom serializers beyond what the field types and defaults describe.
- A knowledge graph of the codebase; the symbol table is enough for this milestone.

## Further Notes

- Starting point: an importer run over the campaign agent's tools folder made 0 tools out of its 22 `@tool` functions, with 104 functions skipped in total (65 of them private helpers).
- Open decision 1: what counts as an injected parameter. Recommended: only types from the configurable list, not names such as `ctx`.
- Open decision 2: whether a function that cannot run is left out or saved marked as needing a runtime. Recommended: left out and reported, with its schema in the report.
- The M8 spec covers the upstream route that these reports point to.

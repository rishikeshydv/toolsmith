# Spec: coding-agent tools (P6)

Status: ready for agent, but starts only after P1 (multi-tenant hardening) and P2 (governance), because tier 2 needs approvals, an audit trail and scoped credentials. Source: the grilling session of 2026-12-16, the P6 plan, ADR 0001 and ADR 0002. Terms (Coding agent, Upstream, Source, Suggested tool) are in the project glossary.

## Problem Statement

Teams want a coding agent to read their codebase, make plans and implement changes end to end, for example to expose an existing agent's tools over MCP so that Toolsmith can import them. Today a coding agent can do that only with broad access it brings itself: a personal token that can reach every repository, no limit on what it may write, no record of what it did, and nothing that stops it from reading a file full of credentials and sending it to its model. A platform team cannot hand that to an agent safely, and Toolsmith, which already knows how to publish governed tools with credentials, versions and a score, offers nothing for this use.

## Solution

Toolsmith publishes a server of coding tools that any coding agent connects to like any MCP client, and governs them. In tier 1 the agent gets read-only tools on one repository chosen by whoever sets it up: read a file, list a tree, search code, plus Toolsmith's own analysis (the importer's reading, the readiness check and the security score). By default, secret-bearing files are refused and credential-looking text is redacted from what is returned, and everything is marked as untrusted data. In tier 2 the agent can create a branch and open a pull request on that one repository, with a credential in the vault that can do nothing else, and every call is recorded. Merging, deleting, force-pushing and running a shell are never offered. The agent keeps running on its own, outside Toolsmith, and keeps its own place to run code and tests (ADR 0002).

## User Stories

1. As a platform engineer, I want to set up a coding-tools server for one repository, so that a coding agent can work on that repository and no other.
2. As a platform engineer, I want the repository's owner and name fixed when I configure the tools, so that the agent cannot point a tool at another repository.
3. As a platform engineer, I want a value the agent sends for a fixed field to be ignored, so that clever wording cannot override it.
4. As a platform engineer, I want fixed parameters to work in paths, query strings and headers of REST tools, so that the pinning covers every place a repository can appear.
5. As a coding agent, I want to read a file from the repository, so that I can understand the code I am changing.
6. As a coding agent, I want to list a directory tree, so that I can find where things are.
7. As a coding agent, I want to search the code, so that I can find definitions and uses without reading everything.
8. As a coding agent, I want Toolsmith's analysis available as tools (what the importer would make of these files, whether a function needs a runtime, the security score), so that I can plan a change that Toolsmith can use.
9. As a security-minded owner, I want paths that usually hold secrets (environment files, keys, certificates) refused by default, so that the agent's model never sees them.
10. As a security-minded owner, I want credential-looking text redacted from any file the agent reads, with a note of how many places were redacted, so that a stray token in code does not leave the building.
11. As a security-minded owner, I want to relax the path rule for my workspace but never the redaction, so that a mistake in one setting cannot expose credentials.
12. As a security-minded owner, I want every result from a read marked as untrusted data in the tool's description, so that the agent is warned that file contents may try to instruct it.
13. As a security-minded owner, I want the tools' powers to stay exactly the same however a file's contents are worded, so that a hostile repository cannot widen what the agent is allowed to do.
14. As a platform engineer, I want a scoped, revocable API token for the agent to call Toolsmith's own tools, so that it never uses a person's login.
15. As a platform engineer, I want API tokens shown once and stored hashed, so that a leaked database does not leak tokens.
16. As a platform engineer, I want revoking a token to take effect on the next call, so that a stolen token stops working at once.
17. As a platform engineer, I want a token to work only for its own workspace and the tools I allowed, so that it cannot reach anything else.
18. As a coding agent, I want to create a branch on the repository, so that my change has a place to live.
19. As a coding agent, I want to open a pull request from that branch, so that a person can review my change.
20. As a platform engineer, I want the credential for those operations to be a vault secret that can only create branches and pull requests on that one repository, so that even a hijacked agent cannot do more.
21. As a platform engineer, I want merge, delete, force-push and writes to the default branch never to be offered, so that the agent can only propose.
22. As a reviewer, I want the pull request to be the only way a change arrives, so that review happens where my team already reviews code.
23. As a security-minded owner, I want every call of every coding tool recorded with who, what and when, so that I can see what an agent did.
24. As a security-minded owner, I want a cap on how many branches and pull requests an agent can create, so that a looping agent cannot flood the repository.
25. As a platform engineer, I want a coding agent to connect to the published endpoint with an access key like any MCP client, so that I learn nothing new to set it up.
26. As a developer, I want documentation for connecting Claude Code and an Agent SDK agent, so that I can start in minutes.
27. As a platform engineer, I want the whole story to work once: an agent changes the campaign agent's repository to expose its tools over MCP and opens a pull request, a person merges it, and Toolsmith imports, scores and publishes the MCP server, so that the idea is proved on a real codebase.
28. As an independent verifier, I want a hostile repository to test with (injection text in files, names and templates, credentials in many forms, huge and binary files, symlinks), so that I can check the protections rather than trust them.
29. As an independent verifier, I want to try to override the fixed repository, so that I can confirm it cannot be done.
30. As an independent verifier, I want to use a revoked token and see it fail, so that revocation is proven.

## Implementation Decisions

- No new execution type. Coding tools are ordinary REST tools that call the git host's API with a vault credential, plus REST tools that call Toolsmith's own API with an API token. This follows ADR 0001 and ADR 0002.
- A fixed parameter is part of a REST tool's definition: a name, a value, and where it goes in the request (path, query, header, body). The input schema shown to the agent omits it. If the agent supplies a value for that name, the value is dropped and the fixed one is sent. The editor, the export and the score understand fixed parameters.
- The curated coding-tools template is a small, hand-written API description of a few operations (read a file's contents, list a tree, search code, create a reference, open a pull request), kept with Toolsmith and imported like any spec. The repository's full API description is too large to import and is not used. Adding an operation to the template is an explicit decision.
- Read tools refuse secret-bearing paths by default and redact credential-looking text from what they return, replacing each redaction with a visible marker and returning the count. The redaction reuses the same patterns the security score uses to find credentials. A workspace setting may relax the path rule; nothing relaxes the redaction.
- Every read result is described to the agent as untrusted data. Descriptions of coding tools state that file contents, names and templates are untrusted.
- Per-workspace API tokens are hashed at rest and shown once, carry a scope (which workspace and which tools), are checked on every call, and can be revoked with effect on the next call. They are the same tokens P2 uses for service accounts and are built once.
- Toolsmith's analysis tools call Toolsmith's own REST API as an upstream with such a token. No internal execution type is added.
- Tier 2 operations are branch creation and pull request creation only, on the fixed repository, with a vault credential scoped to branches and pull requests on that repository. Merge, delete, force-push, writes to the default branch and shell execution are not in the template and cannot be added through settings.
- Audit: every call of a coding tool is written to the P2 audit trail with the caller, the tool, a summary of the inputs, the outcome and the time; credentials never appear in it. A per-agent limit on branches and pull requests per period is enforced.
- Opening a pull request needs no separate Toolsmith approval, because the pull request review is the approval; this decision holds only if the audit trail and scoped credential exist, which is why the milestone starts after P2.
- Code execution (tests, builds) stays with the agent; where a real run is needed a tool forwards to the repository's own CI and returns its result. Toolsmith never runs a repository's tests.

## Testing Decisions

- A good test observes what the agent could see and what the git host would receive: the tool descriptions and input schemas offered to the agent, the results returned, and the requests that reached a stand-in git host (paths, parameters, headers). It does not assert how redaction or pinning is implemented.
- There is one seam: calling a published coding-tools tool through Toolsmith's call path, as service functions, against a stand-in git host API started by the test, with the credential and token machinery real. This follows the existing REST executor tests. API token behavior is observed through the same call path and Toolsmith's request layer.
- Behaviors to cover: reads succeed on the fixed repository and the stand-in sees only that repository; every attempt to override the fixed owner or repository (plain, encoded slashes, different case, in the body, in a header) sends the fixed value or is refused; secret-bearing paths refused and credential-looking text redacted in many spellings with the right count; results marked untrusted; branch and pull request creation work with the scoped credential and produce the expected requests; merge, delete and force-push are not reachable by any input; tokens work, are scoped, are hashed (the stored value is not the token), and stop working after revocation on the next call; audit entries exist with no credential in them; the per-agent cap; hostile file contents do not change which operations or parameters are allowed.
- Real systems belong to the independent verifier: a real GitHub repository with a test credential, a real coding agent connected to the published endpoint, and the end-to-end story on the campaign agent's repository, timed.
- Prior art: the REST executor tests, the leak tests that search every result, trace and log for credentials, the M7 hostile-answer tests, and the walkthrough scripts.

## Out of Scope

- Hosting a coding agent, an agent loop or a repository checkout in Toolsmith (ADR 0002).
- Running a repository's tests, builds or a shell (tier 3).
- Merging, deleting, force-pushing or writing to the default branch.
- A knowledge graph of the codebase.
- Git hosts other than the first one; the template is written for one host and extended later.
- OAuth apps and per-user tokens for the git host.
- Reviewing the pull request on the agent's behalf.

## Further Notes

- Roadmap order, decided with the owner: M8 (MCP upstreams), M9 (importer readiness), P1, P2, then tier 1, then tier 2 of this milestone.
- The motivating story is the campaign agent's repository on GitHub: none of its 22 tools import today, and the route is for a coding agent to expose them over MCP in a reviewed pull request.
- The verifier's attack list is kept in the milestone file, separate from the builder's plan.

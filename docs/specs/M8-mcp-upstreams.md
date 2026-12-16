# Spec: MCP upstreams (M8)

Status: ready for agent. Source: the grilling session of 2026-12-16, the M8 plan, ADR 0001. Terms (Source, Execution type, Upstream, Refresh, Suggested tool) are defined in the project glossary.

## Problem Statement

A team already runs tools inside a service of its own, for example an agent that serves its tools over MCP. Toolsmith today takes in only two Sources: an OpenAPI spec (run as REST calls) and plain Python files (run in a sandbox that has no network and none of the team's packages). A tool that lives in a running service cannot be brought in. The team's alternatives are to rewrite each tool as a self-contained Python function, which cannot work when the tool needs the service's own runtime, or to describe the service as a REST API by hand, which does not apply when the service speaks MCP. As a result the team cannot use Toolsmith's versions, rollback, security score, access keys and published endpoint for the tools it already has.

## Solution

A person gives Toolsmith the address of an MCP server and, if it needs one, a credential from the vault. Toolsmith lists the server's tools, imports all of them (or the ones the person leaves ticked) as tools of a new `mcp` execution type, and forwards each call to the server, the Upstream. The tools then behave like any other tool: they can be tried in the playground and Try Chat, scored, published behind an access key and exported. The upstream's tool list is copied at import so that versions stay immutable. A Refresh compares the upstream's current list with the copy and brings new or changed tools in as suggested tools for a person to accept. Toolsmith never hosts the upstream's code (ADR 0001).

## User Stories

1. As a platform engineer, I want to import the tools of an MCP server by giving its address, so that I don't have to rewrite them as Python functions or as an API spec.
2. As a platform engineer, I want to see the list of the server's tools before they are saved, so that I know what I am about to bring in.
3. As a platform engineer, I want every tool ticked by default and the option to untick some, so that a large server is quick to import but I stay in control.
4. As a platform engineer, I want each imported tool to keep the upstream's name, description and input schema exactly, so that agents see what the upstream author intended.
5. As a platform engineer, I want a tool whose name already exists on my server to be skipped with a clear reason, so that nothing is overwritten silently.
6. As a platform engineer, I want an upstream with more tools than a server may hold to import in part and report the rest, so that I know what was left out.
7. As a platform engineer, I want to choose a credential from the vault for the upstream, so that the server is called with the right authority.
8. As a platform engineer, I want bearer, API-key and basic credentials to work as headers, so that the common ways of protecting an MCP server are covered.
9. As a security-minded owner, I want the credential to be sent by the app and never held by the gateway, so that the published endpoint stays credential-free as it is today.
10. As a security-minded owner, I want the credential scrubbed from every result, trace and log, including a reply that echoes it, so that it cannot leak through the upstream's own output.
11. As a security-minded owner, I want an address with a credential written into it to be refused, so that secrets stay in the vault.
12. As a security-minded owner, I want addresses on private networks and cloud metadata ranges refused (localhost only in development), so that an upstream cannot be used to reach internal systems.
13. As a security-minded owner, I want redirects not followed, so that a public address cannot bounce a call to a private one.
14. As a security-minded owner, I want replies capped in size and time, so that a hostile or broken upstream cannot hang or flood Toolsmith.
15. As a platform engineer, I want a server that speaks only stdio to be refused with a message that explains how to expose it over HTTP, so that I understand why it cannot be imported.
16. As a platform engineer, I want an address that is unreachable, not an MCP server, or not Streamable HTTP to be refused with a clear message and nothing saved, so that a failed import leaves no half-state.
17. As an agent builder, I want to call an `mcp` tool from the playground, so that I can check it works before publishing.
18. As an agent builder, I want the upstream's own error replies to come back as error results, so that I see what the upstream said instead of a vague failure.
19. As an agent builder, I want to use `mcp` tools in Try Chat, so that I can test them with a real model.
20. As an agent builder, I want a published endpoint to serve `mcp` tools to any MCP client, so that my agents reach them through Toolsmith's governed endpoint.
21. As a platform engineer, I want a Refresh action on an upstream's tools, so that I can pick up changes without re-importing by hand.
22. As a platform engineer, I want new upstream tools from a Refresh to arrive as suggested tools, so that nothing goes live without my decision.
23. As a platform engineer, I want a changed upstream tool to arrive as a suggestion that becomes a new version of the same tool when accepted, so that my history stays intact and rollback still works.
24. As a platform engineer, I want a tool the upstream no longer offers to be reported and kept, so that I decide what to do about it.
25. As an agent builder, I want a call to a tool the upstream has removed to fail with a clear message, so that I can tell it is the upstream and not Toolsmith.
26. As a security-minded owner, I want the upstream's tool descriptions shown to me before they go live and treated as untrusted text, so that an upstream cannot steer agents unnoticed.
27. As a platform engineer, I want the security score to cover `mcp` tools, so that a plain-HTTP upstream or an unprotected credential costs points with a link to its checklist item.
28. As a platform engineer, I want the Node.js export to forward `mcp` tools to the upstream with the credential read from an environment variable, so that an exported project works without Toolsmith and holds no secret.
29. As a platform engineer, I want the export's README to name the upstream's address and the variable, so that I can run it without guessing.
30. As an agent builder, I want a draft REST tool created from a pasted curl example or README section, so that an HTTP endpoint without a spec can still be brought in; I want it to arrive as a suggested tool I accept.
31. As a platform engineer, I want versions, rollback and access keys to behave for `mcp` tools exactly as for other tools, so that I learn nothing new to operate them.
32. As an independent verifier, I want hostile upstreams that I can point Toolsmith at, so that I can attack the claims rather than trust them.

## Implementation Decisions

- A new execution type `mcp` joins `rest` and `python`. A tool of this type records the upstream's address, the upstream's own name for the tool, and the vault secret to use, if any. Everything that treats REST specially for addresses and secrets treats `mcp` the same way: the definition checks, the editor, the security score and the export.
- Only Streamable HTTP upstreams are supported, called statelessly with one request per call, as the gateway itself serves. A stdio-only server would mean Toolsmith launching someone's program, which ADR 0001 rules out, so it is refused with an explanation.
- The app, not the gateway, opens the connection to the upstream. The call goes through the same shared call path that the playground, Try Chat and the gateway already use, so the gateway needs no new code and still holds no credential.
- The app gains an MCP client library for listing and calling tools. The Node.js export template already pins a library of that kind.
- An upstream's reply (content, structured content and error flag) is mapped to the call result Toolsmith returns today. An error flag from the upstream becomes an error result, not a Toolsmith failure.
- Import has two steps: list the upstream's tools, then save the chosen ones. The default is all. A name clash is skipped with the reason, as imports do today. Server limits (tools, bytes, import size) are unchanged, and an upstream that exceeds them imports in part with the rest reported.
- Refresh keys an upstream tool by its name and a hash of its description and input schema. New tools and changed tools are created as suggested tools, using the suggested state, accept and reject actions that already exist. Accepting a changed tool adds a new version to the existing tool rather than a second tool. A tool no longer offered is reported and kept; calling it returns a clear error.
- A suggested tool cannot be published, run, copied, exported, scored or listed in the library until accepted, as already decided for suggested tools.
- Safety rules are REST's: public addresses only (localhost only when the development setting allows it), no redirects, size and time caps on replies, credential scrubbing on results and traces, no credential in the address. The upstream's tool descriptions are treated as untrusted text and shown for review.
- The three vault secret types (bearer, API key, basic) are sent as headers. OAuth is deferred to the execution-breadth phase.
- Drafting a REST tool from pasted text reuses the suggestion step: the model drafts the definition, fixed code validates it, and the result is a suggested tool of type `rest`. No new execution type is added for HTTP endpoints without a spec.
- The security score extends the existing secure-channel and credential checks to `mcp` tools. No new check is added.
- Upstream and model failures never leave a half-saved state: an import either saves the chosen tools or saves nothing.

## Testing Decisions

- A good test observes only what a person can see: the tool list that comes back, the call result, the import and refresh report, the refusal messages, the score and export read from the stored tools, and what the upstream received (headers, paths, bodies). It does not assert how the client library or the result mapping is written.
- There is one seam: importing an upstream and calling its tools, as service functions, against a stand-in MCP server that each test starts. Refresh is the same import run again, and export and score read the stored tools, so they need no seam of their own. This follows the existing REST executor tests, which start a stand-in upstream and allow local addresses for the test only.
- Behaviors to cover through that seam: import all and import a subset; names and schemas match the upstream; name clash skipped; over-the-limit import in part; credentials arrive as the right header and appear in no result, trace or log, including an echoed reply; refusals for stdio-only, non-MCP, unreachable and credential-in-address upstreams with nothing saved; redirects, huge replies and slow replies; the upstream's error reply as an error result; refresh with new, changed and removed upstream tools; accept of a changed tool as a new version; suggested tools blocked from publish, run and copy; export forwarding with an environment variable; score changes for a plain-HTTP upstream.
- Real upstreams belong to the independent verifier, not to the unit tests: Toolsmith's own gateway as a real MCP server, a published endpoint called by a real client, and, if the owner supplies an address, the campaign agent's MCP server.
- Prior art: the REST executor and leak tests, the M7 suggestion tests with their stand-in model server, and the walkthrough scripts that drive the real stack.

## Out of Scope

- MCP servers that speak only stdio, and any other way of launching a user's program.
- OAuth to an upstream (planned with execution breadth).
- Following an upstream's tool list live. Tool lists are copied and refreshed on request.
- Reading framework tool code (a PenguiFlow tool and the like). If an agent's tools are internal, the agent exposes them and Toolsmith imports that.
- New execution types for command-line, database or JavaScript tools.
- Hosting any part of an upstream.

## Further Notes

- Decisions and their reasons are in the M8 plan and in ADR 0001 (new kinds of tool forward, they do not host).
- The campaign agent's tools are the motivating case: none of its 22 tools import today, and the route is to expose them through its MCP server and import that server as an upstream.
- The verifier's list of attacks is kept in the milestone file, separate from the builder's plan.

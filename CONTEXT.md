# Toolsmith

Toolsmith turns an API description and Python code into MCP tools that agents can call, and publishes them as a live endpoint.

## Language

**Tool**:
One callable function exposed to agents, with a name, description and input schema. It belongs to one server.
_Avoid_: Function (a function is source code, a tool is what is exposed), endpoint

**Server**:
A set of tools published together under one address, with its own versions and access keys.
_Avoid_: Project, app

**Import**:
Reading an API description or Python files and saving the tools found in them to a server.
_Avoid_: Upload, scan

**Skipped function**:
A Python function the import found but did not turn into a tool, listed in the import report with a reason.
_Avoid_: Ignored function, rejected function

**Suggested tool**:
A tool that waits for a person's decision: one the suggestion step proposed from a skipped function, or one that appeared in an upstream after a refresh. It shows in the server's tool list marked as suggested and cannot be published or run until accepted.
_Avoid_: AI tool, auto-generated tool, draft tool

**Accept**:
A person's decision that a suggested tool becomes an ordinary tool. "Accept all" does this for every suggested tool of a server at once.
_Avoid_: Approve, confirm

**Suggestion step**:
The part of an import, off unless the workspace turned it on, in which a model looks at skipped functions and proposes suggested tools.
_Avoid_: AI layer, AI import

**Reject**:
A person's decision to discard a suggested tool. A rejected suggestion does not come back when the same code is imported again.
_Avoid_: Dismiss, delete

**Risk note**:
A short line on a suggested tool made from a private function, saying what the function appears to read, write or delete.
_Avoid_: Warning, safety label

## Where tools come from and how they run

**Source**:
What a person gives Toolsmith to import from: an OpenAPI spec, Python files, a repository address or the address of a running service.
_Avoid_: Input, upload, origin

**Execution type**:
How a tool runs when it is called: `rest`, `python`, or another way to forward the call.
_Avoid_: Connector, adapter, integration, runtime

**Upstream**:
A running service that Toolsmith forwards a tool's calls to, such as a REST API or an MCP server. Toolsmith does not host an upstream's code.
_Avoid_: Backend, target

**Refresh**:
Comparing an upstream's current tool list with the tools Toolsmith stored from it. New or changed upstream tools arrive as suggested tools; nothing changes on its own.
_Avoid_: Sync, update, re-import


## Agents

**Coding agent**:
An agent, running outside Toolsmith, that reads a codebase, makes plans and changes code. It connects to a Toolsmith endpoint to get the tools it may use; Toolsmith does not run it.
_Avoid_: Orchestrator, builder agent, mcp-orchestrator

# New kinds of tool forward calls; they do not host the user's code

Toolsmith hosts exactly one thing, self-contained Python in a sandbox with no network, and forwards REST calls. To take in more kinds of tool (an existing MCP server, a framework tool such as a PenguiFlow tool), every new execution type forwards to an upstream that already runs somewhere, instead of running the user's code, dependencies, database access and credentials inside Toolsmith. Hosting would make the sandbox's promise (no network, no credentials, nothing but the tool's own files) impossible to keep, and it would put the user's runtime inside the product.

Considered: a hosted runtime per user project (rejected: the sandbox guarantees cannot hold, and every framework needs its own image). Reading a framework tool's code can still help describe it, but the call goes to the service that owns it.

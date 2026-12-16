# Coding agents run outside Toolsmith; Toolsmith supplies and governs their tools

To support coding agents that read a codebase, plan and implement changes, Toolsmith does not host such an agent. The agent (Claude Code, an Agent SDK agent, a PenguiFlow agent) runs on its own and connects to a Toolsmith MCP endpoint; Toolsmith provides the tools it may use and the control around them (scoped credentials, approvals, an audit trail, versioned tool sets, a score). This follows ADR 0001: running a user's agent or code inside Toolsmith would put their runtime and credentials in the product and make the sandbox's promises impossible to keep, and it would put Toolsmith in competition with coding agents that already exist.

Consequence: no write or execute tool is offered to a coding agent before approvals and an audit trail exist; read-only tools can come first.

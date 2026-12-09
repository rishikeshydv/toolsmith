# Decisions

One line of reasoning per decision. Open decisions are tracked in MILESTONES.md.

## Decided

- **Gateway: Go** — network-heavy multi-tenant proxy; Tier 1 official MCP SDK (`github.com/modelcontextprotocol/go-sdk`).
- **Sandboxed execution runs in separate isolated workers, never in the gateway process** — an escape from a tool must not reach other tenants' routing or secrets.
- **One shared multi-tenant gateway, no per-server deployment** — publishing is a data change, so rollback is repointing an endpoint.

## OD-1 (decided in M0)

- **App: TypeScript, Next.js + tRPC** — one codebase for UI and API, and tool-definition types are shared with the UI and the Node.js export.
- **Python import parsing: small Python service using the stdlib `ast` module** — reads functions, type hints and docstrings without executing user code.
- **Database: PostgreSQL** — relational fit for workspace → server → tool with append-only versions; JSONB for schemas; row-level security available for P1 tenant isolation.
- **Cloud: AWS, containers on ECS** — mature primitives for gateway autoscaling (P1) and a clean staging/prod split.
- **Deploy target:** app, gateway and importer on ECS Fargate; sandbox workers on EC2-backed capacity (see OD-2).

## OD-2 (decided in M0)

- **Sandbox: gVisor (`runsc`) containers** — syscall-level isolation with standard container images, which fits the per-server pinned-dependency image built at publish (M5-T4).
- **Consequence:** Fargate does not allow custom container runtimes, so gVisor workers run on EC2-backed ECS (or EKS) nodes. Revisit Firecracker for CLI tools in P3.

# Security policy

Toolsmith stores credentials for other services (an encrypted vault), runs user-supplied Python in a sandbox, and calls addresses that users type in. Security reports are taken seriously.

## Supported versions

Toolsmith has no tagged releases yet. Only the latest commit on `main` is supported; please check that a problem still exists there before reporting it.

## Reporting a vulnerability

**Do not open a public issue** for a security problem.

<!-- TODO(docs): GitHub private vulnerability reporting is currently turned off for this repository. Turn it on (Settings > Code security > Private vulnerability reporting), then replace this comment with: "Report it privately with GitHub's 'Report a vulnerability' button on the Security tab (https://github.com/rishikeshydv/toolsmith/security/advisories/new)." Or name an email address here instead. -->
Until a private channel is listed here, open a public issue that says only that you have a security report and asks how to send it privately. Do not put any details in that issue.

Please include:

- Which part is affected: the app, the gateway, the importer or the sandbox.
- The commit or branch you tested.
- Steps to reproduce, and what an attacker gains (for example reading a stored secret, escaping the sandbox, or making the app call an internal address).
- Any logs or proof of concept. Do not include real credentials.

<!-- TODO(docs): state the expected response time, for example "an acknowledgement within 3 working days". -->

## What counts

Reports about these are especially useful:

- A credential, access key or vault master key appearing anywhere it should not (a response, a log, an export, the database files).
- A Python tool escaping the sandbox, or reading other processes or the host.
- A tool or an imported MCP server making the app reach a private or loopback address when that is not allowed.
- A published server's endpoint accepting a missing, wrong, revoked or another server's access key.

Known limits are written down and are not new findings: see [docs/security-score.md](docs/security-score.md), the sandbox notes in [docs/DECISIONS.md](docs/DECISIONS.md), and the verification reports in [docs/verification/](docs/verification). For example, the macOS sandbox backend is for development only.

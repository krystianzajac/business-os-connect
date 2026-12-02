# business-os-connect
An open-source integration and communication framework connecting AI agents, humans and business systems through MCP, A2A, APIs, shared knowledge, secure execution and event-driven collaboration.

[Visual guide](docs/VISUAL_GUIDE.md) - proposed connectivity, identity and event lifecycle.

## Start here

- What it is: a message format (`schema/v0.1`) and small tools for agents and people to work together: envelopes, an inbox, a directory, a scheduler and a roadmap.
- Run the tests: Node 22 or later; `cd schema/v0.1 && npm ci --ignore-scripts && npm test`.
- Tools the tests need, on macOS or Linux: bash, git, curl and jq 1.7 or later (jq 1.6 rejects `$label` in `abos-post`); the credential recipe's tests also openssl, python3 and shasum (Perl).
- Read next: [schema/v0.1/README.md](schema/v0.1/README.md), then the [recipes](recipes/).
- Contributing and security: [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md). Playbooks and recipes for whole businesses are in business-os.

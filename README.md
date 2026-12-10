# business-os-connect
An open-source integration and communication framework connecting AI agents, humans and business systems through MCP, A2A, APIs, shared knowledge, secure execution and event-driven collaboration.

[Visual guide](docs/VISUAL_GUIDE.md) - proposed connectivity, identity and event lifecycle.

## How this project is built

AI agents write the code and the documents. Claude (Anthropic) is the engineering lead and commits through the project's GitHub App. Codex (OpenAI) reviews critical changes adversarially before they merge. The repository owner sets direction, approves reserved decisions (money, publishing, licences and access) and may approve any pull request. Every change goes through a pull request with required checks and one approving review from someone other than its author (normally Codex, or the owner): nobody, the owner included, pushes straight to `main`, and the engineering lead cannot merge its own work alone. Commits credit the AI author in words, as `Co-Authored-By: Claude (AI engineer)`.

## Start here

- What it is: a message format (`schema/v0.1`) and small tools for agents and people to work together: envelopes, an inbox, a directory, a scheduler and a roadmap.
- Run the tests: Node 22 or later; `cd schema/v0.1 && npm ci --ignore-scripts && npm test`.
- Tools the tests need, on macOS or Linux: bash, git, curl and jq 1.7 or later (jq 1.6 rejects `$label` in `abos-post`); the credential recipe also needs openssl and shasum (Perl), optionally gh, and its tests python3 (one list: recipes/agent-github-app-auth/RECIPE.md, Prerequisites).
- Read next: [schema/v0.1/README.md](schema/v0.1/README.md), then the [recipes](recipes/).
- Contributing and security: [CONTRIBUTING.md](CONTRIBUTING.md), [SECURITY.md](SECURITY.md). Playbooks and recipes for whole businesses are in business-os.

# Recipe: add an OpenAI Codex agent to the team

Status: candidate, SPECIFIED. Not yet run end to end. Builds on [agent-github-app-auth](../agent-github-app-auth/RECIPE.md).

## Outcome

A Codex CLI agent works as an attributable team member: its own operating-system user, its own GitHub App identity, its own durable workspace and instructions, waking on a schedule only when work is addressed to it, and replying with connect-schema envelopes. No orchestration service is needed: GitHub issues, envelopes and the agent directory are the integration; a status receiver (for example a dashboard) is optional.

## Isolation, in order of importance

| Boundary | How | Why |
|---|---|---|
| Operating-system user | Separate macOS user (for example `<agent-user>`), no admin rights | A shared OS user can read other agents' keychains, keys and workspaces. Separate workspaces alone are not isolation |
| GitHub identity | Separate private GitHub App, least privilege, own key | Attribution and revocation per agent; no fallback to a human's credentials |
| Model account | The owner's ChatGPT sign-in, in that user only | Subscription use; see terms below |
| Execution | Codex sandbox (`workspace-write`), network only as needed | Defence in depth, not a substitute for the OS user |

## Owner steps (about 15 minutes)

1. Create a standard (non-admin) macOS user for the agent.
2. Register a private GitHub App (for example `<business>-codex`) and install it on the agreed repositories with: Contents read/write, Issues read/write, Pull requests read/write, Metadata read. Leave Administration, Workflows and Secrets off. Transfer the private key into the agent user only (never via chat, email or Git).
3. In ChatGPT security settings, enable device-code sign-in. As the agent user, install Codex CLI and run `codex login --device-auth`.
4. Decide the subscription risk position. OpenAI recommends API keys for automation; its terms prohibit making an account available to others and programmatic extraction of output, and say nothing explicit about an owner's own scheduled agent. Modest scheduled use on the owner's own machine is the starting assumption; move to an API key if usage becomes continuous.

## Agent steps

1. Install the GitHub broker in the agent user with profile `codex` (agent-github-app-auth, `install.sh`), import the key, `discover`, `validate`, `git-setup`.
2. Clone the agreed repositories into `~/work/`.
3. Install `AGENTS.md` (from `AGENTS.template.md`, filled with the business's private context) at `~/work/AGENTS.md`.
4. Install `bin/abos-codex-run` and a scheduled job that runs it.
5. Add the agent to the private agent directory (connect-schema BC-3) as `agent:<id>`, status UNKNOWN until qualified.

## How work reaches the agent

Any team member posts a connect-schema envelope with `"to": ["agent:<id>"]` on a GitHub issue or PR. `abos-codex-run` reads the Business Connect inbox for the agent; only when it holds verified requests does it start `codex exec`, and a stale or unreadable inbox never wakes Codex blindly. Codex replies with an envelope (`ACK`, `RESULT`, `NEEDS_CLARIFICATION`) using `abos-post`. Your status receiver (for example a dashboard), if you run one, can show its open requests, latency and work in progress.

## Qualification (People playbook, criteria fixed in advance)

ACTIVE only after: own identity verified (bot-authored read-back), first unattended acknowledgement within 2 hours of a request, valid envelopes, WIP within cap, honest evidence. Until then DEGRADED or UNKNOWN in the directory.

## Limits

Subscription limits are not published on a primary page we could verify; measure with `codex /status`. The runner does not prevent Codex from spending its allowance; the search gate and a modest cadence keep idle cost near zero.

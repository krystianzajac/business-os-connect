# Recipe: onboard an AI agent to GitHub with its own identity

Status: candidate. TESTED LOCALLY with offline tests against a mock API, and used in one deployment. Reviewed twice, by separate reviewers. **Host credential isolation: NOT ENFORCED** by this recipe. See [Evidence](#evidence-and-limits).

## Outcome

An AI agent works in GitHub under its own auditable identity:

- short-lived credentials that renew automatically;
- access limited to an explicit repository allowlist;
- **no credential fallback through the provided git and `gh` path**: git and `gh`, as configured by this recipe, never use a human's or another project's credentials.

This recipe does **not** prevent the agent's runtime from reaching other credentials on the same host by other routes (files, keychain, other tools). That broader guarantee requires a separate OS user, a separate machine or an independently enforced sandbox, verified on its own (see [Limits](#evidence-and-limits)).

Every comment, commit and pull request it makes is attributable to the agent, not to a person.

## When to use it

- A new agent (any vendor) joins a business that coordinates through GitHub.
- An agent currently borrows a human's personal access token, OAuth session or `gh` login.
- Several agents share a host and each needs a separate, revocable identity.

Do not use it as a substitute for host isolation. A GitHub App is a separate GitHub identity, not an operating-system boundary. See [Limits](#evidence-and-limits).

## Roles and touchpoints

| Step | Who | Why |
|---|---|---|
| Register the GitHub App, choose permissions, install on selected repositories | Human owner | Creating identities and granting access are reserved owner decisions |
| Generate and transfer the private key | Human owner | The key is a credential; it must never pass through chat, email or Git |
| Import, discover, validate, isolate | Agent | Deterministic, testable, repeatable |
| Branch protection on default branches | Human owner (admin) | Permissions alone do not stop an App with contents write from pushing to `main` |
| Revoke or rotate | Human owner or agent | Either can revoke tokens; only the owner can revoke the App or its key |

## Owner steps (about 10 minutes)

1. **Register a private GitHub App** under the owning account: Settings, Developer settings, GitHub Apps, New. Suggested name: `<business>-<role>` (for example `acme-engineering`).
   - Webhook: inactive (polling is enough to start).
   - Repository permissions, least privilege for an engineering agent: Contents read/write, Issues read/write, Pull requests read/write, Metadata read (mandatory), and optionally Actions, Checks and Commit statuses read.
   - Leave Administration, Workflows, Secrets and all account permissions off.
   - "Only on this account".
2. **Install** it on *selected* repositories only.
3. **Generate a private key** and copy the `.pem` file directly to the agent host. For example `scp key.pem agent@host:~/.ai-business-os/incoming/`, run from the owner's own machine. Do not paste it anywhere. On macOS, files in Downloads may be blocked from Terminal by privacy controls; move the file with Finder first.
4. **Protect default branches** (ruleset: require a pull request, block force pushes and deletion). The agent cannot do this; its validation reports where protection is missing.
5. GitHub Apps cannot create repositories on a personal account. Create any new repository yourself and add it to the installation.

## Agent steps

```sh
# 1. Install the tools (runs the offline test suite first)
./install.sh

# 2. Import the key into the OS keychain (or --backend file), verify it, discover the installation
abos-gh-app import-key ~/.ai-business-os/incoming/<key>.pem --app-id <APP_ID> --owner <OWNER>
rm ~/.ai-business-os/incoming/<key>.pem        # then ask the owner to delete their copy

# 3. Declare what you expect, then validate end to end
abos-gh-app set REQUIRED_REPOS repo-a,repo-b
echo '{"metadata":"read","contents":"write","issues":"write","pull_requests":"write"}' \
  > ~/.ai-business-os/github-app/engineering/required-permissions.json
abos-gh-app validate

# 4. Isolate git and gh for every command the agent runs
export GIT_CONFIG_GLOBAL=~/.ai-business-os/gitconfig   # see "Isolated git config" below
export GIT_CONFIG_NOSYSTEM=1 GIT_TERMINAL_PROMPT=0

# 5. Work
abos-gh-app clone repo-a                 # clone with the App identity, global helpers discarded
abos-gh-app gh issue list -R <OWNER>/repo-a
abos-watch                                # new activity since last run, excluding own posts
```

### Isolated git config

`GIT_CONFIG_GLOBAL` points at an agent-only file and `GIT_CONFIG_NOSYSTEM=1` ignores the system file, so no human or system credential helper (such as `osxkeychain` or another project's token helper) is ever consulted:

```ini
[user]
	name = <app-slug>[bot]
	email = <bot-user-id>+<app-slug>[bot]@users.noreply.github.com
[credential]
	helper =
	helper = "!'/path/to/abos-gh-app' --profile engineering git-credential"
	useHttpPath = true
[core]
	askPass =
```

The empty `helper =` line discards every inherited helper. The broker's helper answers only for `https://github.com/<OWNER>/<repo>`, which requires `useHttpPath` and rejects dot segments and extra path components. For anything else, including a request with no path, it replies `quit=1`. That tells git to stop: no further helper, terminal prompt or askpass program (such as an IDE's `GIT_ASKPASS`) is consulted. The broker's own git calls also unset `GIT_ASKPASS`/`SSH_ASKPASS`. Set the same variables in the agent runtime's own settings (for Claude Code, the project's `.claude/settings.local.json` `env`), so they apply to every command.

## What the tools do

| Tool | Purpose |
|---|---|
| `abos-gh-app` | Signs an RS256 app JWT and mints installation tokens (optionally narrowed to repositories and permissions). Caches them in the keychain and renews them under a PID-owned lock: below 10 minutes remaining for `token`, below 5 minutes for git and `gh`. Also acts as git credential helper, `gh` wrapper, validator and read-only `api` client |
| `abos-watch` | Bounded, deduplicated poll of new and closed issues/PRs, issue comments and review comments across the allowlist. Skips the agent's own posts and uses one cursor per repository and event type. Follows full pages, has an overlap window for clock skew, holds items beyond the output cap for the next run, uses a run lock, and leaves all cursors unchanged unless every read succeeded. PR review summaries and reopen events are not yet covered |
| `abos-doorbell` | Optional: pushes a pointer line to a never-merge pull request branch, so a hosted agent subscribed to PR activity wakes up; rate-capped |
| `install.sh` | Runs the tests, then installs **copies** (not symlinks) of the tools |

Security properties:
- **By design, verified by independent code review (not by automated test):** the private key reaches `openssl` through a pipe and tokens reach `curl` through a config pipe, so neither appears in process arguments; the config file is parsed key by key, never sourced.
- **Covered by tests:** `token` refuses to print to a terminal; directories are `0700` and file-backend secrets `0600`; the helper refuses (`quit=1`) other hosts, other owners, missing paths and dot-segment paths; no askpass or human helper fallback; curl URL globbing is rejected; plain-http API URLs are rejected except on localhost; `forget` deletes the key even when offline.
- **Key at rest:** with the keychain backend the key lives in the OS keychain. With `--backend file` it is stored **at rest** (base64, which is not encryption) in a `0600` file. Use the file backend only where no credential store exists, and record the residual risk.

## Validation checklist (run live, record results)

| Check | Expected |
|---|---|
| `abos-gh-app validate` | All PASS; WARN lists any permission granted but not required |
| Token for a repository outside the installation | HTTP 422 |
| Token requesting a permission beyond the grant | HTTP 422 |
| Repository-scoped token lists repositories | Only that repository |
| `abos-gh-app revoke`, then use the old token | HTTP 401; the next call mints a fresh token |
| `git credential fill` for another owner or host | Nothing returned |
| Plain `gh auth status` | Not logged in (no stored session to fall back to) |
| A comment posted by the agent, read back via the API | `user.login` is `<slug>[bot]`, `performed_via_github_app` is the App |
| Default branch protection | Report per repository; if unprotected, keep the agent on branches and draft PRs and tell the owner |

Prove isolation with **non-secret canaries** (the test suite simulates a global helper that returns a fake human token). Never inspect, hash or exercise real unrelated credentials to prove they are not used.

## Evidence and limits

- Offline suite: `tests/run_tests.sh --keychain` runs 84 checks: each broker check against both the keychain and file backends, plus the watcher. Without `--keychain`, the broker checks run against the file backend only. The checks cover:
  - JWT signing verified by the mock server, caching, renewal and concurrency (one mint for six parallel callers);
  - scope denial, revocation, credential-helper isolation and refusal cases, askpass fallback, TTY refusal and validation pass/fail;
  - watcher dedupe, self-filtering, failure handling, pagination and output-cap holding.
- **Not provided by this recipe:**
  - host isolation (agents running as the same OS user can read each other's keychain items and files; use separate OS users or machines);
  - branch protection;
  - a durable scheduler (`abos-watch` is a building block; something must run it);
  - inbound webhooks;
  - independent review.
- macOS-first: the keychain backend uses the `security` tool. Linux works with `--backend file` (mode `0600` files in a `0700` directory), which is weaker; prefer a secret service or the platform's credential store when adapting.
- If the host reboots, the macOS login keychain may stay locked until a console login. Detect this with `abos-gh-app validate` and fall back deliberately, never silently.

## Precautions

1. Isolate git config before the first network call: a global credential helper on the host can lend an agent somebody else's credential.
2. A hosted agent that posts through a person's account cannot be told from that person: give every agent its own identity, or treat that channel as unauthenticated.
3. Test harnesses need the same care as the tool: terminal emulators, background jobs and read-only installs fail for reasons of their own.
4. Never edit a tool in place while something uses it; install tested copies.

## Licence

Proposed Apache-2.0 for executable tools in this repository (pending the licensing PR and owner approval).

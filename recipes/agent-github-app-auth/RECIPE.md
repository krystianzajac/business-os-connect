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

## Prerequisites

The one list; the script headers and the repository README agree with it.

| Need | For |
|---|---|
| bash 3.2 or later, openssl, curl | every command |
| jq 1.7 or later | every command (the README asks 1.7 for the repository's other tools too) |
| `shasum` (ships with Perl; minimal Linux images may lack it) | every command: token cache keys and the import check |
| git | `clone`, `git-setup`, the credential helper and the `validate` git check |
| `gh` (optional) | `abos-gh-app gh` and its `validate` check |
| the macOS `security` tool | the keychain backend (the default). Without it, choose `--backend file` yourself |
| python3 | the offline tests only |

`abos-gh-app` names a missing prerequisite and stops; the tests list every missing one before they start.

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
   - A feedback-only agent needs less; see [Feedback-only profile](#feedback-only-profile).
   - **Changing permissions later takes two steps**: save them on the App, then **accept** the new permissions on **each installation** (GitHub shows a review request on the installation's settings page). Until they are accepted, tokens keep the old set: requests fail with "Resource not accessible by integration" and git says "Repository not found". This applies when restoring permissions removed by mistake too. Then run `abos-gh-app validate`: it mints a fresh token and prints the permissions that token actually carries.
2. **Install** it on *selected* repositories only.
3. **Generate a private key** and move the `.pem` file to the agent host, into the locked directory the agent made (agent step 0). It must never pass through chat, email or Git. Use one of these routes:
   1. **Password vault (preferred where you have one)**: add the key file to a vault item shared only with the agent. The agent reads it with a read-only vault credential **straight into** `~/.ai-business-os/incoming/` (written to the file, never printed or read into its conversation), imports it, then deletes the copy.
   2. **Host with SSH**: from your own computer, `scp key.pem agent@host:~/.ai-business-os/incoming/` (or `rsync`).
   3. **Hosted agent with a file-transfer tool**: the platform's own file-copy tool, run from your computer and approved by you, writing straight into the locked directory.
   4. **A secret-only input** offered by the platform, which never enters the conversation: use it, then write the value to the locked directory. Check first that a multi-line value survives intact.

   **Exposure rule**: if the key is pasted into the conversation, attached as a chat message, or read into the agent's conversation in any way, it is in a transcript. Treat it as exposed: delete that key on the App and generate a new one.
   On macOS, files in Downloads may be blocked from Terminal by privacy controls; move the file with Finder first.
4. **Protect default branches** (ruleset: require a pull request, block force pushes and deletion). The agent cannot do this; its validation reports where protection is missing.
5. GitHub Apps cannot create repositories on a personal account. Create any new repository yourself and add it to the installation.

## Agent steps

```sh
# 0. Before the owner moves the key: a directory only you can read
mkdir -p ~/.ai-business-os && mkdir -m 700 ~/.ai-business-os/incoming

# 1. Install the tools (runs the offline test suite first; on failure it shows the failing checks)
./install.sh

# 2. Import the key into the OS keychain, verify it, discover the installation.
#    On a host without the macOS keychain this stops and says so: choose --backend file
#    yourself (weaker at rest, see below). It never switches backend on its own.
abos-gh-app import-key ~/.ai-business-os/incoming/<key>.pem --app-id <APP_ID> --owner <OWNER>
rm ~/.ai-business-os/incoming/<key>.pem
abos-gh-app status                             # "private key: present" (the key is never printed)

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

After the import: ask the owner to delete their own copy of the key, including the browser download and any trash or recycle folder, and the vault item if one was used only for the hand-over. Rotate the key on a schedule the owner chooses (generate a new one, import it, delete the old one on the App).

### One safe form for tokens

A token goes into a variable or a pipe, and nowhere else:

```sh
TOKEN="$(abos-gh-app token --repos repo-a --perms '{"issues":"write"}')"
```

Do not add redirections such as `2>&1` or `>file` to a token command, and do not wrap it in a command that echoes its output: a wrong order prints the token once, and a printed token must be revoked (`abos-gh-app revoke`). `token` refuses to print to a terminal.

This search finds the common forms of it in your own repository. Each line it prints needs a look:

```sh
git grep -nE 'abos-gh-app([[:space:]]+--profile[[:space:]=]+[^[:space:]]+)?[[:space:]]+token([[:space:]][^|;&)]*)?&?>' -- . ':!*/agent-github-app-auth/tests/*'
```

It matches text and does not parse the shell, so printing nothing is not proof. It looks for a redirection written after `token`, up to the next `;`, `|`, `&` or `)`. It misses one placed before the command, after an argument that holds one of those characters, on another line, or around a script or alias that calls the command. Read each token command in a review as well.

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

## Permissions each command needs

The App's permissions decide what works; a missing one shows as HTTP 403 ("Resource not accessible by integration"), or as "Repository not found" from git.

| Command or tool | Endpoints or action | Permission needed |
|---|---|---|
| `import-key`, `discover` | `GET /app`, `GET /app/installations` (App JWT), token mint, `GET /users/<bot>` | none beyond the installation (Metadata read is always granted) |
| `token [--repos] [--perms]` | `POST /app/installations/<id>/access_tokens` | each permission asked for must be held; a repository outside the installation is refused (422) |
| git credential helper (`clone`, `git fetch`, `git push`) | token for the one repository git asks about | Contents write (or read with `ABOS_GH_GIT_CONTENTS=read`) and Metadata read; without them git gets `quit=1` |
| `gh ARGS` | whatever the `gh` command calls | that command's permission; `ABOS_GH_REPOS` and `ABOS_GH_PERMS` narrow the token |
| `api /PATH` | `GET` on the path | issues and issue comments: Issues read; `/pulls`, `/pulls/comments`: Pull requests read; `/contents/` (README, issue templates): Contents read; `/repos/<owner>/<repo>`: Metadata read |
| `validate` | JWT check, fresh token mint, `GET /installation/repositories` | none extra |
| `validate` with `REQUIRED_REPOS` | `GET /repos/<owner>/<repo>`, then `git ls-remote` through the helper | Metadata read; the git line needs Contents (skip it with `ABOS_GH_SKIP_GIT=1`) |
| `validate` with `gh` on `PATH` | `gh api /installation/repositories` | none extra (skip it with `ABOS_GH_SKIP_GH=1`) |
| `status`, `config`, `revoke`, `forget` | local only; `revoke` calls `DELETE /installation/token` | none |
| `abos-watch` kind `issue` | `GET /repos/<owner>/<repo>/issues` | Issues read |
| `abos-watch` kind `comment` | `GET /repos/<owner>/<repo>/issues/comments` | Issues read |
| `abos-watch` kind `review` | `GET /repos/<owner>/<repo>/pulls/comments` | Pull requests read |
| `abos-doorbell` | clone and push to its branch | Contents write |

Settings that change what is checked or read:

| Variable | Effect |
|---|---|
| `ABOS_WATCH_KINDS` | Kinds `abos-watch` reads, comma-separated from `issue`, `comment`, `review`. Default: all three. A kind not listed is not read and not claimed as covered; the output's first line names the kinds (`kinds=...`). A failed read of a listed kind still fails the run and keeps the cursor. `validate` warns when a listed kind needs a permission the App does not hold |
| `ABOS_GH_GIT_CONTENTS` | `write` (default) or `read`: the contents level the credential helper asks for |
| `ABOS_GH_SKIP_GIT=1` | `validate` skips the `git ls-remote` line (for an App without Contents) |
| `ABOS_GH_SKIP_GH=1` | `validate` skips the `gh` line |

### Feedback-only profile

For an agent that only files and reads issues (for example, feedback to another organisation's intake repository):

- App permissions: Issues read and write, Metadata read. Add Contents read only if the agent must read README files or issue templates with `api`.
- `required-permissions.json`: `{"metadata":"read","issues":"write"}` (add `"contents":"read"` if granted).
- `abos-watch` with `ABOS_WATCH_KINDS=issue,comment`.
- `validate` with `ABOS_GH_SKIP_GIT=1` when `REQUIRED_REPOS` is set and Contents is not granted.
- Does not work without the missing permissions: git clone, fetch and push (Contents); `api` on `/contents/` (Contents); pull requests and review comments (Pull requests).

## What the tools do

| Tool | Purpose |
|---|---|
| `abos-gh-app` | Signs an RS256 app JWT and mints installation tokens (optionally narrowed to repositories and permissions). Caches them in the keychain, keyed to the API, App, owner, installation, repositories and permissions, and renews them under a PID-owned lock; a token replaced before it expires stays in the revocation index, so `revoke` reaches every token still live: below 10 minutes remaining for `token`, below 5 minutes for git and `gh`. Also acts as git credential helper (its token covers only the repository git asked about), `gh` wrapper, validator (always on a freshly minted token) and read-only `api` client |
| `abos-watch` | Bounded, deduplicated poll of new and closed issues/PRs, issue comments and review comments (the kinds in `ABOS_WATCH_KINDS`) across the allowlist. Skips the agent's own posts and uses one cursor per repository and event type. Follows full pages, has an overlap window for clock skew, holds items beyond the output cap for the next run, uses a run lock, and leaves all cursors unchanged unless every read succeeded. PR review summaries and reopen events are not yet covered |
| `abos-doorbell` | Optional: pushes a pointer line to a never-merge pull request branch, so a hosted agent subscribed to PR activity wakes up; rate-capped |
| `install.sh` | Runs the tests (on failure it prints the failing checks and missing prerequisites), then installs **copies** (not symlinks) of the tools |

Security properties:
- **By design, verified by independent code review (not by automated test):** the private key reaches `openssl` through a pipe and tokens reach `curl` through a config pipe, so neither appears in process arguments; the config file is parsed key by key, never sourced.
- **Covered by tests:** `token` refuses to print to a terminal; directories are `0700` and file-backend secrets `0600`; the helper refuses (`quit=1`) other hosts, other owners, missing paths and dot-segment paths; the helper's token names only the requested repository with contents and metadata, and a refused mint gives `quit=1`; no askpass or human helper fallback; `api` rejects whitespace, quotes, backticks, `$`, backslashes, `..` and brackets, and reports non-2xx answers with their status; plain-http API URLs are rejected except on localhost; `validate` never reports a cached token; the token cache is bound to the installation; `revoke` reaches tokens superseded by repeated validation; a token's record leaves the revocation index only after GitHub confirms revocation or its valid expiry time has passed (an unreadable secret store or a missing or invalid expiry keeps the record, blocks replacing a cache entry that cannot be read, and is reported as incomplete until the store recovers; with GitHub unreachable, `revoke` and `erase` keep it as pending revocation, `status` shows it, and the next `revoke` retries it); revocation and minting share the profile lock; an App with Issues and Metadata only, including `abos-watch` with and without `ABOS_WATCH_KINDS`; import on a host without the keychain tool fails with the working options and leaves no profile; `forget` deletes the key even when offline.
- **Key at rest:** with the keychain backend the key lives in the OS keychain. With `--backend file` it is stored **at rest** (base64, which is not encryption) in a `0600` file. Use the file backend only where no credential store exists, choose it explicitly (`--backend file` or `ABOS_GH_SECRET_BACKEND=file`; the tool never falls back to it on its own), and record the residual risk.

## Validation checklist (run live, record results)

| Check | Expected |
|---|---|
| `abos-gh-app validate` | All PASS; the token line shows the permissions a freshly minted token carries; WARN lists any permission granted but not required |
| Token for a repository outside the installation | HTTP 422 |
| Token requesting a permission beyond the grant | HTTP 422 |
| Repository-scoped token lists repositories | Only that repository |
| `abos-gh-app revoke`, then use the old token | HTTP 401; the next call mints a fresh token |
| `abos-gh-app revoke` while GitHub is unreachable | Exits non-zero, reports the tokens pending revocation; run it again when online |
| `git credential fill` for another owner or host | Nothing returned |
| Plain `gh auth status` | Not logged in (no stored session to fall back to) |
| A comment posted by the agent, read back via the API | `user.login` is `<slug>[bot]`, `performed_via_github_app` is the App |
| Default branch protection | Report per repository; if unprotected, keep the agent on branches and draft PRs and tell the owner |

Prove isolation with **non-secret canaries** (the test suite simulates a global helper that returns a fake human token). Never inspect, hash or exercise real unrelated credentials to prove they are not used.

## Evidence and limits

- Offline suite, expected result `passed: N  failed: 0`:
  - Linux, or macOS without `--keychain` (file backend; this is what CI runs): **114** checks.
  - macOS with `tests/run_tests.sh --keychain` (the broker checks also against the keychain backend): **146** checks expected (114 plus 32 keychain-backend checks; this count is worked out, not yet run in this version).
  - The checks cover:
    - JWT signing verified by the mock server, caching, renewal and concurrency (one mint for six parallel callers);
    - scope denial, revocation, credential-helper isolation, scope and refusal cases, askpass fallback, TTY refusal and validation pass/fail on a fresh token;
    - `api` input rejection and non-2xx reporting; an App with reduced permissions; import on a host without the keychain tool;
    - watcher dedupe, self-filtering, failure handling, kinds setting, pagination and output-cap holding.
- **Not provided by this recipe:**
  - host isolation (agents running as the same OS user can read each other's keychain items and files; use separate OS users or machines);
  - branch protection;
  - a durable scheduler (`abos-watch` is a building block; something must run it);
  - inbound webhooks;
  - independent review.
- macOS-first: the keychain backend uses the `security` tool. Linux works with `--backend file`, chosen explicitly, (mode `0600` files in a `0700` directory), which is weaker; prefer a secret service or the platform's credential store when adapting.
- If the host reboots, the macOS login keychain may stay locked until a console login. Detect this with `abos-gh-app validate` and fall back deliberately, never silently.

## Precautions

1. Isolate git config before the first network call: a global credential helper on the host can lend an agent somebody else's credential.
2. A hosted agent that posts through a person's account cannot be told from that person: give every agent its own identity, or treat that channel as unauthenticated.
3. Test harnesses need the same care as the tool: terminal emulators, background jobs and read-only installs fail for reasons of their own.
4. Never edit a tool in place while something uses it; install tested copies.

## Licence

Proposed Apache-2.0 for executable tools in this repository (pending the licensing PR and owner approval).

#!/usr/bin/env bash
# Offline test suite for abos-gh-app against a mock GitHub API.
# Usage: tests/run_tests.sh [--keychain]   (--keychain also exercises the macOS keychain backend)
# Expected: "passed: N  failed: 0"; N per platform and backend is stated in RECIPE.md, Evidence.
set -uo pipefail

missing=""
for c in bash git curl jq openssl python3 shasum; do command -v "$c" >/dev/null 2>&1 || missing="$missing $c"; done
[ -z "$missing" ] || { echo "missing prerequisite(s):$missing (see RECIPE.md, Prerequisites)" >&2; exit 1; }

HERE="$(cd "$(dirname "$0")" && pwd)"
TOOL="$HERE/../bin/abos-gh-app"
WORK="$(mktemp -d "${TMPDIR:-/tmp}/abos-gh-app-test.XXXXXX")"
PORT=$((20000 + RANDOM % 20000))
PASS=0; FAIL=0
BACKENDS="file"; [ "${1:-}" = "--keychain" ] && BACKENDS="file keychain"

cleanup() {
  [ -n "${MOCK_PID:-}" ] && kill "$MOCK_PID" 2>/dev/null
  for b in $BACKENDS; do ABOS_HOME="$WORK/home-$b" "$TOOL" --profile "t-$b" forget >/dev/null 2>&1; done
  rm -rf "$WORK"
}
trap cleanup EXIT

ok()   { PASS=$((PASS + 1)); printf '  ok   %s\n' "$1"; }
bad()  { FAIL=$((FAIL + 1)); printf '  FAIL %s\n' "$1"; [ -n "${2:-}" ] && printf '       %s\n' "$2"; }
check() { local name="$1"; shift; if "$@" >/dev/null 2>&1; then ok "$name"; else bad "$name"; fi; }
mints() { jq -r .mints "$WORK/state.json"; }
perm() { stat -c %a "$1" 2>/dev/null || stat -f %Lp "$1"; }   # GNU (Linux) first, then BSD (macOS)
export -f perm

openssl genrsa -out "$WORK/key.pem" 2048 2>/dev/null
openssl rsa -in "$WORK/key.pem" -pubout -out "$WORK/pub.pem" 2>/dev/null
openssl genrsa -out "$WORK/wrong.pem" 2048 2>/dev/null
MOCK_FAIL_REPO_FILE="$WORK/fail-repo" MOCK_GRANTED_FILE="$WORK/granted.json" MOCK_TOKEN_TTL=3000 python3 -I "$HERE/mock_github.py" "$PORT" "$WORK/pub.pem" 123456 "$WORK/state.json" &
MOCK_PID=$!
for _ in $(seq 50); do curl -s "http://127.0.0.1:$PORT/app" >/dev/null 2>&1 && break; sleep 0.1; done

export ABOS_GH_API_URL="http://127.0.0.1:$PORT" ABOS_GH_SKIP_GIT=1 ABOS_GH_SKIP_GH=1

for B in $BACKENDS; do
  echo "backend: $B"
  export ABOS_HOME="$WORK/home-$B"
  T() { "$TOOL" --profile "t-$B" "$@"; }

  # setup
  check "rejects non-key file" bash -c "! '$TOOL' --profile t-$B import-key '$HERE/run_tests.sh' --app-id 1 --owner x"
  check "rejects non-numeric app id" bash -c "! '$TOOL' --profile t-$B import-key '$WORK/key.pem' --app-id abc --owner x"
  if T import-key "$WORK/key.pem" --app-id 123456 --owner example-owner --backend "$B" 2>"$WORK/imp.err"; then
    ok "import-key + discover"
  else bad "import-key + discover" "$(cat "$WORK/imp.err")"; fi
  check "config records installation" grep -qx 'INSTALLATION_ID=4242' "$ABOS_HOME/github-app/t-$B/config.env"
  check "config records bot login" grep -qx 'BOT_LOGIN=test-agent-app\[bot\]' "$ABOS_HOME/github-app/t-$B/config.env"
  check "config dir is private" bash -c "[ \"\$(perm '$ABOS_HOME/github-app/t-$B')\" = 700 ]"
  if [ "$B" = file ]; then
    # the file backend DOES hold the key at rest (base64); it must at least be owner-only.
    check "file backend secrets are owner-only (0600)" bash -c "[ \"\$(perm '$ABOS_HOME/github-app/t-$B/secrets/private-key')\" = 600 ]"
  fi
  check "status does not leak key or token" bash -c "! '$TOOL' --profile t-$B status | grep -qE 'PRIVATE|ghs_'"

  # tokens, caching, renewal
  T revoke 2>/dev/null; m0="$(mints)"
  tok1="$(T token)"; tok2="$(T token)"
  [ -n "$tok1" ] && [ "$tok1" = "$tok2" ] && [ "$(mints)" = $((m0 + 1)) ] && ok "token minted once then cached" || bad "token caching" "tok1=$tok1 tok2=$tok2 mints=$(mints)"
  tok3="$(T token --min-ttl 3499)"
  [ "$tok3" != "$tok1" ] && [ "$(mints)" = $((m0 + 2)) ] && ok "renews when remaining ttl below threshold" || bad "renewal" "tok3=$tok3"
  tokr="$(T token --repos repo-one --perms '{"issues":"write"}')"
  [ -n "$tokr" ] && [ "$tokr" != "$tok3" ] && ok "down-scoped token is separate" || bad "down-scoped token"
  check "rejects scope wider than installation" bash -c "! '$TOOL' --profile t-$B token --perms '{\"administration\":\"write\"}'"
  check "rejects malformed repo list" bash -c "! '$TOOL' --profile t-$B token --repos 'a b'"

  # concurrency: parallel callers with a stale cache should cause a single mint
  T revoke 2>/dev/null
  m0="$(mints)"
  pids=""
  for i in 1 2 3 4 5 6; do ( T token > "$WORK/par.$i" ) & pids="$pids $!"; done
  for p in $pids; do wait "$p"; done
  [ "$(mints)" = $((m0 + 1)) ] && [ "$(sort -u "$WORK"/par.* | wc -l | tr -d ' ')" = 1 ] && ok "concurrent callers share one mint" || bad "concurrency" "mints delta $(( $(mints) - m0 ))"
  rm -f "$WORK"/par.*

  # JWT is really verified: wrong key must fail
  cp "$ABOS_HOME/github-app/t-$B/config.env" "$WORK/config.bak"
  "$TOOL" --profile "t-$B-wrong" import-key "$WORK/wrong.pem" --app-id 123456 --owner example-owner --backend "$B" >/dev/null 2>&1
  [ $? -ne 0 ] && ok "wrong private key rejected by server" || bad "wrong key accepted"
  "$TOOL" --profile "t-$B-wrong" forget >/dev/null 2>&1

  # git credential helper
  out="$(printf 'protocol=https\nhost=github.com\npath=example-owner/repo-one.git\n\n' | T git-credential get)"
  printf '%s' "$out" | grep -q '^password=ghs_mock' && ok "credential helper answers for owner" || bad "credential helper owner" "$out"
  out="$(printf 'protocol=https\nhost=github.com\npath=someone-else/repo.git\n\n' | T git-credential get)"
  [ "$out" = "quit=1" ] && ok "credential helper refuses other owners (quit=1)" || bad "helper leaked to other owner" "$out"
  out="$(printf 'protocol=https\nhost=gitlab.com\npath=example-owner/r.git\n\n' | T git-credential get)"
  [ "$out" = "quit=1" ] && ok "credential helper refuses other hosts (quit=1)" || bad "helper leaked to other host" "$out"
  # fail closed without a path or with dot segments, and say quit=1
  out="$(printf 'protocol=https\nhost=github.com\n\n' | T git-credential get)"
  [ "$out" = "quit=1" ] && ok "helper refuses (quit=1) when git sends no path" || bad "helper without path" "$out"
  out="$(printf 'protocol=https\nhost=github.com\npath=example-owner/../other/x.git\n\n' | T git-credential get)"
  [ "$out" = "quit=1" ] && ok "helper refuses dot-segment owner bypass" || bad "helper dot segments" "$out"
  out="$(printf 'protocol=https\nhost=github.com\npath=example-owner/a/b.git\n\n' | T git-credential get)"
  [ "$out" = "quit=1" ] && ok "helper refuses extra path components" || bad "helper extra components" "$out"
  # no URL globbing through the api command
  check "api rejects curl glob characters" bash -c "! '$TOOL' --profile t-$B api '/repos/x/{a,b}'"
  # no plain-http API endpoint except localhost
  check "rejects non-https API URL" bash -c "! ABOS_GH_API_URL=http://example.com '$TOOL' --profile t-$B token --min-ttl 0 >/dev/null"
  printf 'protocol=https\nhost=github.com\npath=example-owner/repo-one.git\n\n' | T git-credential erase
  [ ! -s "$ABOS_HOME/github-app/t-$B/token-index" ] && ok "erase revokes and drops cached tokens" || bad "erase"

  # git-setup isolates the repo from global credential helpers (e.g. a human's token)
  git init -q "$WORK/repo-$B"
  T git-setup "$WORK/repo-$B" 2>/dev/null
  out="$(cd "$WORK/repo-$B" && printf 'protocol=https\nhost=github.com\npath=example-owner/repo-one.git\n\n' \
        | GIT_CONFIG_GLOBAL="$HERE/fixtures/global-with-other-helper.gitconfig" GIT_TERMINAL_PROMPT=0 git credential fill 2>&1)"
  printf '%s' "$out" | grep -q '^password=ghs_mock' && ok "repo uses App helper, global helper bypassed" || bad "helper isolation" "$out"
  printf '%s' "$out" | grep -q 'HUMAN-TOKEN' && bad "global human helper was consulted" || ok "human credential never returned"
  # an askpass program (e.g. an IDE's) must not fill in when the App helper refuses
  printf '#!/bin/sh\necho ASKPASS-HUMAN-SECRET\n' > "$WORK/askpass.sh"; chmod +x "$WORK/askpass.sh"
  out="$(cd "$WORK/repo-$B" && printf 'protocol=https\nhost=github.com\npath=someone-else/repo.git\n\n' \
        | GIT_ASKPASS="$WORK/askpass.sh" SSH_ASKPASS="$WORK/askpass.sh" GIT_CONFIG_GLOBAL="$HERE/fixtures/global-with-other-helper.gitconfig" GIT_TERMINAL_PROMPT=0 git credential fill 2>&1)"
  printf '%s' "$out" | grep -qE 'ASKPASS-HUMAN|HUMAN-TOKEN' && bad "askpass/human fallback reached" "$out" || ok "no askpass or human fallback for out-of-scope owner"
  check "commit identity is the bot" bash -c "[ \"\$(git -C '$WORK/repo-$B' config user.email)\" = '9999+test-agent-app[bot]@users.noreply.github.com' ]"

  # validate
  printf '{"metadata":"read","contents":"write","issues":"write","pull_requests":"write"}' > "$ABOS_HOME/github-app/t-$B/required-permissions.json"
  T set REQUIRED_REPOS repo-one,repo-two
  T validate > "$WORK/val.out" 2>&1 && ok "validate passes with sufficient permissions" || bad "validate pass" "$(cat "$WORK/val.out")"
  printf '{"metadata":"read","workflows":"write"}' > "$WORK/req2.json"
  T validate --required "$WORK/req2.json" > "$WORK/val2.out" 2>&1 && bad "validate should fail on missing permission" || ok "validate fails on missing permission"
  grep -q 'WARN  permission contents granted but not required' "$WORK/val2.out" && ok "validate warns on excess permission" || bad "excess warning"
  T set REQUIRED_REPOS repo-one,repo-missing
  T validate > "$WORK/val3.out" 2>&1 && bad "validate should fail on missing repo" || ok "validate fails on missing repo"

  # tty guard, revoke, forget
  check "token refuses a terminal" bash -c "python3 -I -c 'import os,subprocess,sys; m,s=os.openpty(); r=subprocess.run(sys.argv[1:],stdout=s,stderr=subprocess.PIPE); sys.stdout.write(r.stderr.decode())' '$TOOL' --profile t-$B token | grep -q refusing"
  tokv="$(T token)"
  code="$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $tokv" "$ABOS_GH_API_URL/installation/repositories")"
  T revoke 2>/dev/null
  code2="$(curl -s -o /dev/null -w '%{http_code}' -H "Authorization: Bearer $tokv" "$ABOS_GH_API_URL/installation/repositories")"
  [ "$code" = 200 ] && [ "$code2" = 401 ] && ok "revoke invalidates the token server-side" || bad "revoke" "before=$code after=$code2"
  [ ! -s "$ABOS_HOME/github-app/t-$B/token-index" ] && ok "revoke clears the cache index" || bad "revoke index"
  # forget must delete the key even when the API is unreachable
  T token >/dev/null
  ABOS_GH_API_URL=http://127.0.0.1:1 "$TOOL" --profile "t-$B" forget 2>/dev/null
  check "forget removes private key even offline" bash -c "'$TOOL' --profile t-$B status | grep -q 'private key:    MISSING'"
  unset -f T
done

# ---------------------------------------------------------------- watcher
echo "watcher"
export ABOS_HOME="$WORK/home-watch"
WATCH="$HERE/../bin/abos-watch"
W() { ABOS_GH_PROFILE=t-watch "$WATCH" "$@"; }
"$TOOL" --profile t-watch import-key "$WORK/key.pem" --app-id 123456 --owner example-owner --backend file >/dev/null 2>&1
"$TOOL" --profile t-watch set REQUIRED_REPOS repo-one,repo-two
now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
fixture() { curl -s -o /dev/null -X POST --data-binary "$3" "$ABOS_GH_API_URL/_fixture/$1/$2"; }
comment() { # repo id author body
  fixture comment "$1" "{\"id\":$2,\"updated_at\":\"$(now)\",\"user\":{\"login\":\"$3\"},\"body\":\"$4\",\"html_url\":\"u\",\"issue_url\":\"https://x/repos/example-owner/$1/issues/7\"}"
}
W --reset 1 >/dev/null
out="$(W)"; [ "$out" = "${out#NO_NEW_ACTIVITY}" ] && bad "watch: empty start" "$out" || ok "watch: nothing new on empty start"
sleep 1; comment repo-one 1 alice "hello there"
out="$(W)"; printf '%s' "$out" | grep -q 'NEW_ACTIVITY count=1' && printf '%s' "$out" | grep -q 'hello there' && ok "watch: reports a new comment" || bad "watch: new comment" "$out"
out="$(W)"; printf '%s' "$out" | grep -q '^NO_NEW_ACTIVITY' && ok "watch: same comment not reported twice" || bad "watch: dedupe" "$out"
sleep 1; comment repo-two 2 'test-agent-app[bot]' "my own post"
out="$(W)"; printf '%s' "$out" | grep -q '^NO_NEW_ACTIVITY' && ok "watch: own posts ignored" || bad "watch: self filter" "$out"
sleep 1; fixture issue repo-one "{\"number\":7,\"title\":\"old issue\",\"state\":\"open\",\"created_at\":\"2020-01-01T00:00:00Z\",\"closed_at\":null,\"updated_at\":\"$(now)\",\"user\":{\"login\":\"alice\"},\"html_url\":\"u\"}"
out="$(W)"; printf '%s' "$out" | grep -q '^NO_NEW_ACTIVITY' && ok "watch: issue bump without new comment is not noise" || bad "watch: issue noise" "$out"
sleep 1; fixture issue repo-two "{\"number\":8,\"title\":\"brand new\",\"state\":\"open\",\"created_at\":\"$(now)\",\"closed_at\":null,\"updated_at\":\"$(now)\",\"user\":{\"login\":\"bob\"},\"html_url\":\"u\"}"
out="$(W --peek)"; printf '%s' "$out" | grep -q '\[issue-new\] repo-two#8' && ok "watch: new issue reported" || bad "watch: new issue" "$out"
out="$(W --peek)"; printf '%s' "$out" | grep -q 'repo-two#8' && ok "watch: peek does not advance cursor" || bad "watch: peek" "$out"
W >/dev/null
sleep 1; comment repo-one 3 alice "survives failure"; echo repo-two > "$WORK/fail-repo"
W >/dev/null 2>&1 && bad "watch: should fail when a repo read fails" || ok "watch: exits non-zero when a read fails"
rm -f "$WORK/fail-repo"
out="$(W)"; printf '%s' "$out" | grep -q 'survives failure' && ok "watch: cursor held, nothing lost after failure" || bad "watch: lost event after failure" "$out"

# items beyond the output cap are held, not dropped
W >/dev/null; sleep 1; comment repo-one 10 carol "overflow-one"; sleep 1; comment repo-one 11 carol "overflow-two"
out="$(ABOS_WATCH_MAX=1 W)"; printf '%s' "$out" | grep -q 'overflow-one' && printf '%s' "$out" | grep -q 'held for the next run' && ok "watch: cap holds extra items" || bad "watch: cap" "$out"
out="$(W)"; printf '%s' "$out" | grep -q 'overflow-two' && ! printf '%s' "$out" | grep -q 'overflow-one' && ok "watch: held item delivered next run, once" || bad "watch: held item" "$out"
# a full page does not lose the remainder
sleep 1; for n in 20 21 22; do comment repo-two $n dave "page-item-$n"; sleep 1; done
all=""; for run in 1 2 3 4 5; do o="$(ABOS_WATCH_PAGE=2 W 2>&1)"; all="$all
$o"; case "$o" in NO_NEW_ACTIVITY*) break ;; esac; done
c=0; for n in 20 21 22; do printf '%s' "$all" | grep -q "page-item-$n" && c=$((c+1)); done
[ $c -eq 3 ] && ok "watch: pagination beyond one page loses nothing" || bad "watch: pagination" "$all"
dup=$(printf '%s\n' "$all" | grep -c 'page-item-20' || true)
[ "$dup" -eq 1 ] && ok "watch: no duplicates across paged runs" || bad "watch: paged duplicates" "$all"
unset -f W

# the doorbell has no default repository or branch: without both it stops before writing or calling anything
DB="$HERE/../bin/abos-doorbell"; DH="$WORK/doorbell-home"; mkdir -p "$DH"; printf '#!/bin/sh\necho "$@" >> "%s/broker.log"\n' "$DH" > "$DH/broker"; chmod +x "$DH/broker"
for env in "" "ABOS_DOORBELL_REPO=example-repo" "ABOS_DOORBELL_BRANCH=example/doorbell"; do
  out="$(env -u ABOS_DOORBELL_REPO -u ABOS_DOORBELL_BRANCH $env ABOS_HOME="$DH/home" ABOS_GH_BROKER="$DH/broker" bash "$DB" EX-ABC-001 https://github.com/example/repo/issues/1 2>&1)"; rc=$?
  [ $rc -eq 2 ] && printf '%s' "$out" | grep -q "no default repository or branch" && [ ! -e "$DH/home" ] && [ ! -e "$DH/broker.log" ] && ok "doorbell: refuses without repo and branch (${env:-neither}), writes nothing" || bad "doorbell: no default (${env:-neither})" "rc=$rc $out"
done

# ---------------------------------------------------------------- git credential helper scope
echo "credential helper scope"
H() { printf 'protocol=https\nhost=github.com\npath=%s\n\n' "$1" | "$TOOL" --profile t-watch git-credential get; }
lastreq() { jq -c '.last_req' "$WORK/state.json"; }
"$TOOL" --profile t-watch revoke 2>/dev/null; m0="$(mints)"
out="$(H example-owner/repo-one.git)"
printf '%s' "$out" | grep -q '^password=ghs_mock' && ok "helper: answers for an installed repository" || bad "helper: answer" "$out"
[ "$(lastreq)" = '{"repositories":["repo-one"],"permissions":{"contents":"write","metadata":"read"}}' ] \
  && ok "helper: token request names only that repository, contents write and metadata read" || bad "helper: token scope" "$(lastreq)"
H example-owner/repo-one.git >/dev/null
[ "$(mints)" = $((m0 + 1)) ] && ok "helper: second get for the same repository reuses the cached token" || bad "helper: cache" "mints delta $(( $(mints) - m0 ))"
H example-owner/repo-two >/dev/null
[ "$(mints)" = $((m0 + 2)) ] && [ "$(jq -c '.repositories' <<<"$(lastreq)")" = '["repo-two"]' ] && ok "helper: another repository gets its own token" || bad "helper: per-repo token" "$(lastreq)"
out="$(printf 'protocol=https\nhost=github.com\npath=example-owner/repo-one.git\n\n' | ABOS_GH_GIT_CONTENTS=read "$TOOL" --profile t-watch git-credential get)"
printf '%s' "$out" | grep -q '^password=ghs_mock' && [ "$(jq -c '.permissions' <<<"$(lastreq)")" = '{"contents":"read","metadata":"read"}' ] \
  && ok "helper: ABOS_GH_GIT_CONTENTS=read asks for contents read" || bad "helper: read mode" "$(lastreq)"
out="$(H example-owner/not-installed.git 2>/dev/null)"
[ "$out" = "quit=1" ] && ok "helper: refused mint (422) for a repository outside the installation gives quit=1" || bad "helper: 422" "$out"
out="$(printf 'protocol=https\nhost=github.com\npath=example-owner/repo-one.git\n\n' | ABOS_GH_GIT_CONTENTS=admin "$TOOL" --profile t-watch git-credential get 2>/dev/null)"
[ "$out" = "quit=1" ] && ok "helper: unknown ABOS_GH_GIT_CONTENTS value gives quit=1" || bad "helper: bad mode" "$out"

# ---------------------------------------------------------------- api input and status
echo "api"
for p in '/repos/a b' $'/repos/a\tb' '/repos/a"b' "/repos/a'b" '/repos/a`b' '/repos/a$b' '/repos/a\b' '/repos/../x' '/repos/a[1]' '/repos/a]'; do
  err="$("$TOOL" --profile t-watch api "$p" 2>&1 >/dev/null)"; rc=$?
  [ $rc -ne 0 ] && printf '%s' "$err" | grep -q 'disallowed characters' && ok "api rejects $(printf '%q' "$p")" || bad "api rejects $(printf '%q' "$p")" "rc=$rc $err"
done
err="$("$TOOL" --profile t-watch api /repos/example-owner/not-installed 2>&1 >/dev/null)"; rc=$?
[ $rc -ne 0 ] && printf '%s' "$err" | grep -q 'HTTP 404' && ok "api reports a non-2xx response as an error with its status" || bad "api non-2xx" "rc=$rc $err"

# ---------------------------------------------------------------- reduced App (issues and metadata only)
echo "reduced App"
# the token cache is bound to the installation: after the profile's installation changes, a cached token is not reused
"$TOOL" --profile t-watch token >/dev/null
"$TOOL" --profile t-watch set INSTALLATION_ID 999
"$TOOL" --profile t-watch token >/dev/null 2>&1 && bad "cache reused across installations" || ok "token cache is bound to the installation id"
out="$(H example-owner/repo-one.git 2>/dev/null)"
[ "$out" = "quit=1" ] && ok "helper does not reuse another installation's token" || bad "helper cache across installations" "$out"
"$TOOL" --profile t-watch set INSTALLATION_ID 4242
# every minted token stays revocable: repeated fresh validation supersedes tokens, revoke must still reach them all
live() { jq -r .live "$WORK/state.json"; }
"$TOOL" --profile t-watch revoke 2>/dev/null; l0="$(live)"
for i in 1 2 3; do "$TOOL" --profile t-watch validate >/dev/null 2>&1; done
l1="$(live)"
"$TOOL" --profile t-watch revoke 2>/dev/null
[ "$l1" -ge $((l0 + 3)) ] && [ "$(live)" = "$l0" ] && ok "revoke reaches tokens superseded by repeated validation" || bad "superseded tokens left live" "before=$l0 during=$l1 after=$(live)"
[ ! -s "$ABOS_HOME/github-app/t-watch/token-index" ] && ok "revoke empties the index after superseded tokens" || bad "index after revoke"
# a record leaves the index only when GitHub confirms revocation or the token has expired
IDX="$ABOS_HOME/github-app/t-watch/token-index"; OFF=http://127.0.0.1:1
"$TOOL" --profile t-watch revoke 2>/dev/null; l0="$(live)"
"$TOOL" --profile t-watch token >/dev/null
ABOS_GH_API_URL=$OFF "$TOOL" --profile t-watch revoke 2>"$WORK/rv.err"; rc=$?
[ $rc -ne 0 ] && grep -q 'revocation incomplete: 1 token' "$WORK/rv.err" && [ "$(grep -c . "$IDX")" = 1 ] && grep -q '^token-s-' "$IDX" \
  && ok "revoke with GitHub unreachable reports it and keeps the token pending" || bad "unconfirmed revoke" "rc=$rc $(cat "$WORK/rv.err") index=$(cat "$IDX" 2>/dev/null)"
"$TOOL" --profile t-watch status | grep -q 'PENDING REVOCATION' && ok "status shows the pending token" || bad "status pending"
m0="$(mints)"; "$TOOL" --profile t-watch token >/dev/null
[ "$(mints)" = $((m0 + 1)) ] && ok "a pending token is never served from the cache" || bad "pending token served"
"$TOOL" --profile t-watch revoke 2>/dev/null && [ "$(live)" = "$l0" ] && [ ! -s "$IDX" ] \
  && ok "the next revoke retries the pending token and confirms both" || bad "pending retry" "live=$(live) l0=$l0"
# erase with GitHub unreachable must not drop the only record
H example-owner/repo-one.git >/dev/null
printf 'protocol=https\nhost=github.com\npath=example-owner/repo-one.git\n\n' | ABOS_GH_API_URL=$OFF "$TOOL" --profile t-watch git-credential erase 2>/dev/null
[ "$(grep -c . "$IDX")" = 1 ] && ok "erase with GitHub unreachable keeps the record" || bad "erase dropped the record" "$(cat "$IDX" 2>/dev/null)"
out="$(H example-owner/repo-one.git)"; printf '%s' "$out" | grep -q '^password=ghs_mock' && ok "after erase the helper mints a new token" || bad "helper after erase" "$out"
"$TOOL" --profile t-watch revoke 2>/dev/null && [ "$(live)" = "$l0" ] && [ ! -s "$IDX" ] \
  && ok "every token from erase and re-mint is accounted for and revoked" || bad "erase accounting" "live=$(live) l0=$l0"
# revoke waits for the profile lock that minting holds
"$TOOL" --profile t-watch token >/dev/null; LK="$ABOS_HOME/github-app/t-watch/.lock"
sleep 30 & SP=$!; mkdir "$LK"; printf '%s' "$SP" > "$LK/pid"
( "$TOOL" --profile t-watch revoke >/dev/null 2>&1 ) & RP=$!
sleep 1.5; held=0; kill -0 "$RP" 2>/dev/null && [ "$(grep -c . "$IDX")" = 1 ] && held=1
rm -rf "$LK"; kill "$SP" 2>/dev/null; wait "$RP" 2>/dev/null; wait "$SP" 2>/dev/null
[ $held = 1 ] && [ "$(live)" = "$l0" ] && [ ! -s "$IDX" ] && ok "revoke waits for the minting lock, then revokes" || bad "revoke lock" "held=$held live=$(live) l0=$l0"
# concurrent renewal during revocation: nothing escapes the index
pids=""
for i in 1 2 3 4; do ( "$TOOL" --profile t-watch token --min-ttl 3499 >/dev/null 2>&1 ) & pids="$pids $!"; done
( "$TOOL" --profile t-watch revoke >/dev/null 2>&1 ) & pids="$pids $!"
for i in 5 6; do ( "$TOOL" --profile t-watch token --min-ttl 3499 >/dev/null 2>&1 ) & pids="$pids $!"; done
for p in $pids; do wait "$p"; done
"$TOOL" --profile t-watch revoke 2>/dev/null && [ "$(live)" = "$l0" ] && [ ! -s "$IDX" ] \
  && ok "tokens renewed during a concurrent revoke are all accounted for and revoked" || bad "concurrent renewal" "live=$(live) l0=$l0"

# an unreadable secret store or an unreadable expiry never settles a token: the record stays until
# GitHub confirms the revocation or a valid expiry time has passed, then recovery accounts for it
SD="$ABOS_HOME/github-app/t-watch/secrets"
"$TOOL" --profile t-watch revoke 2>/dev/null; l0="$(live)"
"$TOOL" --profile t-watch token >/dev/null; kf="$(grep -v '^token-s-' "$IDX" | head -1)"
chmod 000 "$SD/$kf"
if cat "$SD/$kf" >/dev/null 2>&1; then
  echo "  skip unreadable-store checks: file permissions do not stop this user (running as root)"; chmod 600 "$SD/$kf"
else
  "$TOOL" --profile t-watch revoke 2>"$WORK/rv.err"; rc=$?
  [ $rc -ne 0 ] && grep -q 'could not be read' "$WORK/rv.err" && grep -qx "$kf" "$IDX" && [ "$(live)" = $((l0 + 1)) ] \
    && ok "revoke with an unreadable store keeps the record, reports incomplete, revokes nothing it cannot see" || bad "unreadable revoke" "rc=$rc $(cat "$WORK/rv.err") index=$(cat "$IDX")"
  m0="$(mints)"; "$TOOL" --profile t-watch token >/dev/null 2>"$WORK/tk.err"; rc=$?
  [ $rc -ne 0 ] && [ "$(mints)" = "$m0" ] && grep -qx "$kf" "$IDX" && ok "an unreadable cache entry is never replaced: no new mint, record kept" || bad "unreadable replaced" "rc=$rc mints=$m0/$(mints) $(cat "$WORK/tk.err")"
  chmod 600 "$SD/$kf"
  "$TOOL" --profile t-watch revoke 2>/dev/null && [ "$(live)" = "$l0" ] && [ ! -s "$IDX" ] \
    && ok "after the store recovers, revoke accounts for the kept token" || bad "recovery after unreadable" "live=$(live) l0=$l0"
fi
# a superseded entry that cannot be read during renewal is kept, not pruned
"$TOOL" --profile t-watch token >/dev/null
ABOS_GH_API_URL=$OFF "$TOOL" --profile t-watch revoke 2>/dev/null; sf="$(grep '^token-s-' "$IDX" | head -1)"
if [ -n "$sf" ]; then
  chmod 000 "$SD/$sf"
  if cat "$SD/$sf" >/dev/null 2>&1; then chmod 600 "$SD/$sf"; echo "  skip unreadable superseded entry check (running as root)"; else
    "$TOOL" --profile t-watch token --min-ttl 3499 >/dev/null 2>&1
    grep -qx "$sf" "$IDX" && ok "renewal keeps a superseded entry it cannot read" || bad "sweep pruned unreadable" "$(cat "$IDX")"
    chmod 600 "$SD/$sf"
  fi
else bad "no superseded entry to test"; fi
"$TOOL" --profile t-watch revoke 2>/dev/null && [ "$(live)" = "$l0" ] && [ ! -s "$IDX" ] \
  && ok "every token from the unreadable-store cases is accounted for and revoked" || bad "unreadable accounting" "live=$(live) l0=$l0"
# a secrets folder that cannot be searched says nothing about its entries: the record stays until it can
"$TOOL" --profile t-watch token >/dev/null; kd="$(grep -v '^token-s-' "$IDX" | head -1)"
chmod 000 "$SD"
if ls "$SD" >/dev/null 2>&1; then
  chmod 700 "$SD"; echo "  skip unsearchable-folder check: file permissions do not stop this user (running as root)"
else
  "$TOOL" --profile t-watch revoke 2>"$WORK/rv.err"; rc=$?
  chmod 700 "$SD"
  [ $rc -ne 0 ] && grep -qx "$kd" "$IDX" && [ "$(live)" = $((l0 + 1)) ] \
    && ok "revoke with an unsearchable secrets folder keeps the record and reports incomplete" || bad "unsearchable folder" "rc=$rc $(cat "$WORK/rv.err") index=$(cat "$IDX")"
  "$TOOL" --profile t-watch revoke 2>/dev/null && [ "$(live)" = "$l0" ] && [ ! -s "$IDX" ] \
    && ok "after the folder is searchable again, revoke accounts for the kept token" || bad "recovery after unsearchable" "live=$(live) l0=$l0"
fi
# an unreadable or missing expiry is not proof of expiry
breakexp() { local f="$SD/$1"; base64 --decode < "$f" | jq -c "$2" | base64 | tr -d '\n' > "$f.new"; mv "$f.new" "$f"; }
"$TOOL" --profile t-watch token >/dev/null; kf="$(grep -v '^token-s-' "$IDX" | head -1)"
breakexp "$kf" 'del(.exp)'
ABOS_GH_API_URL=$OFF "$TOOL" --profile t-watch revoke 2>"$WORK/rv.err"; rc=$?
[ $rc -ne 0 ] && [ "$(grep -c . "$IDX")" = 1 ] && [ "$(live)" = $((l0 + 1)) ] \
  && ok "a missing expiry with GitHub unreachable is not treated as expired: record kept" || bad "missing expiry dropped" "rc=$rc live=$(live) index=$(cat "$IDX")"
"$TOOL" --profile t-watch token --min-ttl 3499 >/dev/null
sf="$(grep '^token-s-' "$IDX" | head -1)"; [ -n "$sf" ] && breakexp "$sf" '.exp = "soon"'
"$TOOL" --profile t-watch token --min-ttl 3499 >/dev/null 2>&1
[ -n "$sf" ] && grep -qx "$sf" "$IDX" && ok "renewal keeps a superseded entry whose expiry is invalid" || bad "sweep pruned invalid expiry" "$(cat "$IDX")"
"$TOOL" --profile t-watch revoke 2>/dev/null && [ "$(live)" = "$l0" ] && [ ! -s "$IDX" ] \
  && ok "after recovery, revoke asks GitHub about the entries with invalid expiry and settles them" || bad "invalid expiry accounting" "live=$(live) l0=$l0"

# validate never trusts a cached token: cache one, change the App's grant, validate must show the new grant
"$TOOL" --profile t-watch token >/dev/null; m0="$(mints)"
printf '{"metadata":"read","issues":"write"}' > "$WORK/granted.json"
printf '{"metadata":"read"}' > "$WORK/req-fresh.json"
"$TOOL" --profile t-watch validate --required "$WORK/req-fresh.json" > "$WORK/valf.out" 2>&1
grep -q 'PASS  fresh installation token minted now (permissions it carries: {"metadata":"read","issues":"write"})' "$WORK/valf.out" && [ "$(mints)" -gt "$m0" ] \
  && ok "validate mints a fresh token and reports the permissions it carries, never a cached one" || bad "validate fresh token" "$(cat "$WORK/valf.out")"
export ABOS_HOME="$WORK/home-reduced"
R() { "$TOOL" --profile t-r "$@"; }
R import-key "$WORK/key.pem" --app-id 123456 --owner example-owner --backend file >/dev/null 2>&1 && ok "reduced: import and discover work" || bad "reduced: import"
R set REQUIRED_REPOS repo-one
check "reduced: api reads issue comments" R api /repos/example-owner/repo-one/issues/comments
err="$(R api /repos/example-owner/repo-one/pulls/comments 2>&1 >/dev/null)"; rc=$?
[ $rc -ne 0 ] && printf '%s' "$err" | grep -q 'HTTP 403' && ok "reduced: api reports 403 on review comments" || bad "reduced: api 403" "rc=$rc $err"
out="$(printf 'protocol=https\nhost=github.com\npath=example-owner/repo-one.git\n\n' | R git-credential get 2>/dev/null)"
[ "$out" = "quit=1" ] && ok "reduced: helper gives quit=1 when the App has no contents permission" || bad "reduced: helper" "$out"
printf '{"metadata":"read","issues":"write"}' > "$ABOS_HOME/github-app/t-r/required-permissions.json"
R validate > "$WORK/valr.out" 2>&1 && ok "reduced: validate passes the feedback-only profile" || bad "reduced: validate" "$(cat "$WORK/valr.out")"
grep -q "WARN  abos-watch kind 'review' needs pull_requests read" "$WORK/valr.out" && ok "reduced: validate warns that the review kind is not covered" || bad "reduced: kinds warning" "$(cat "$WORK/valr.out")"
ABOS_WATCH_KINDS=issue,comment R validate > "$WORK/valr2.out" 2>&1
! grep -q "abos-watch kind" "$WORK/valr2.out" && ok "reduced: no kinds warning once review is not listed" || bad "reduced: kinds warning with issue,comment" "$(cat "$WORK/valr2.out")"
RW() { ABOS_GH_PROFILE=t-r "$WATCH" "$@"; }
RW --reset 1 >/dev/null; sleep 1; comment repo-one 30 erin "reduced-comment"
cp "$ABOS_HOME/state/watch-t-r.json" "$WORK/wr.before"
RW >/dev/null 2>"$WORK/wr.err"; rc=$?
[ $rc -ne 0 ] && grep -q 'failed reading reviews' "$WORK/wr.err" && cmp -s "$WORK/wr.before" "$ABOS_HOME/state/watch-t-r.json" \
  && ok "watch: by default a 403 on review comments fails the run and keeps the cursor" || bad "watch: default fail-closed" "rc=$rc $(cat "$WORK/wr.err")"
out="$(ABOS_WATCH_KINDS=issue,comment RW)"; rc=$?
[ $rc -eq 0 ] && printf '%s' "$out" | grep -q 'reduced-comment' && printf '%s' "$out" | head -1 | grep -q 'kinds=issue,comment ' \
  && ok "watch: ABOS_WATCH_KINDS=issue,comment reports the comment and names the kinds" || bad "watch: kinds issue,comment" "rc=$rc $out"
for k in "" "issue,bogus" "issue,,comment" "Issue"; do
  ABOS_WATCH_KINDS="$k" RW --peek >/dev/null 2>&1; rc=$?
  [ $rc -eq 2 ] && ok "watch: rejects ABOS_WATCH_KINDS='$k'" || bad "watch: kinds '$k'" "rc=$rc"
done
rm -f "$WORK/granted.json"
unset -f R RW

# ---------------------------------------------------------------- host without the keychain tool
echo "host without a keychain"
NB="$WORK/nosec-bin"; mkdir -p "$NB"
IFS=: read -ra pdirs <<<"$PATH"
for d in "${pdirs[@]}"; do for f in "$d"/*; do
  n="${f##*/}"; [ "$n" = security ] || [ -e "$NB/$n" ] || { [ -x "$f" ] && [ ! -d "$f" ] && ln -s "$f" "$NB/$n"; }
done; done
export ABOS_HOME="$WORK/home-nokc"
for b in "" "--backend keychain"; do
  err="$(env -u ABOS_GH_SECRET_BACKEND PATH="$NB" "$TOOL" --profile t-nokc import-key "$WORK/key.pem" --app-id 123456 --owner example-owner $b 2>&1)"; rc=$?
  [ $rc -ne 0 ] && printf '%s' "$err" | grep -q -- '--backend file' && printf '%s' "$err" | grep -q 'ABOS_GH_SECRET_BACKEND=file' && ! printf '%s' "$err" | grep -q 'try SECRET_BACKEND' \
    && ok "no keychain (${b:-default}): fails and names the options that work" || bad "no keychain (${b:-default}): message" "rc=$rc $err"
  [ ! -e "$ABOS_HOME/github-app/t-nokc/config.env" ] && [ ! -e "$ABOS_HOME/github-app/t-nokc/secrets" ] \
    && ok "no keychain (${b:-default}): no silent file fall-back and no half-written profile" || bad "no keychain (${b:-default}): profile left behind"
done
err="$(env -u ABOS_GH_SECRET_BACKEND PATH="$NB" "$TOOL" --profile t-nokc import-key "$WORK/key.pem" --app-id 123456 --owner example-owner --backend file 2>&1)"; rc=$?
[ $rc -eq 0 ] && printf '%s' "$err" | grep -q 'stored in file backend' && ok "no keychain: --backend file, chosen explicitly, works" || bad "no keychain: explicit file" "rc=$rc $err"
# a key store that fails after the backend check must also leave no config.env behind
mkdir -p "$ABOS_HOME/github-app/t-broken"; : > "$ABOS_HOME/github-app/t-broken/secrets"   # a file where the secrets directory goes
"$TOOL" --profile t-broken import-key "$WORK/key.pem" --app-id 123456 --owner example-owner --backend file >/dev/null 2>&1; rc=$?
[ $rc -ne 0 ] && [ ! -e "$ABOS_HOME/github-app/t-broken/config.env" ] && ok "failed key store leaves no config.env" || bad "failed key store" "rc=$rc"
NB2="$WORK/noshasum-bin"; mkdir -p "$NB2"; for f in "$NB"/*; do [ "${f##*/}" = shasum ] || ln -s "$(readlink "$f")" "$NB2/${f##*/}"; done
err="$(PATH="$NB2" "$TOOL" --profile t-nokc status 2>&1)"; rc=$?
[ $rc -ne 0 ] && printf '%s' "$err" | grep -q "missing prerequisite 'shasum'" && ok "a missing prerequisite is named" || bad "missing prerequisite" "rc=$rc $err"

# ---------------------------------------------------------------- the recipe's search for redirected token commands
echo "redirected token commands"
CHECK="$(grep -E '^git grep -nE .abos-gh-app' "$HERE/../RECIPE.md")"
LR="$WORK/lint-repo"; mkdir -p "$LR"; git -C "$LR" init -q
lint() { printf '%s\n' "$1" > "$LR/job.sh"; git -C "$LR" add job.sh; (cd "$LR" && sh -c "$CHECK"); }
[ -n "$CHECK" ] && ok "the recipe holds the search" || bad "the recipe holds the search"
for line in 'T="$(abos-gh-app token --repos a 2>&1)"' 'abos-gh-app token >out.txt' 'abos-gh-app --profile p token 2>err >&2' \
            'abos-gh-app  token  >out.txt' 'abos-gh-app --profile=p token>out.txt' "$(printf 'abos-gh-app\ttoken\t>out')" \
            'abos-gh-app --profile  p  token &>out' 'echo start >log; abos-gh-app token 2>&1'; do
  [ -n "$(lint "$line")" ] && ok "found: $line" || bad "not found: $line"
done
for line in 'T="$(abos-gh-app token --repos a)"' 'abos-gh-app token | tool >log' 'abos-gh-app validate >log' \
            'T="$(abos-gh-app token --repos a)"; echo done >log' 'abos-gh-app token --repos a; echo done >log' \
            'abos-gh-app token --repos a && echo done >log' 'abos-gh-app token --repos a & echo done >log' \
            'abos-gh-app status; echo token >log'; do
  [ -z "$(lint "$line")" ] && ok "left alone: $line" || bad "wrongly found: $line"
done

echo
echo "passed: $PASS  failed: $FAIL"
[ "$FAIL" -eq 0 ]

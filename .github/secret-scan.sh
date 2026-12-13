#!/usr/bin/env bash
# Secret scan for CI: every commit reachable from HEAD, then the checked-out files.
#   secret-scan.sh GITLEAKS_BINARY     (run from the repository root, with full history)
# On a pull request HEAD is GitHub's merge of the change into main, so this covers the pull request's own commits,
# including a key added and then removed, and main. The file scan also covers what a merge commit itself changed,
# which a commit scan does not read.
# Fails on a finding and on anything that stops the scan being complete. Prints the rule, file, line and commit of
# a finding, never the text that matched. Allowed text: .gitleaks.toml only, one exact entry each, with a reason.
set -euo pipefail
gitleaks=${1:?usage: secret-scan.sh GITLEAKS_BINARY}
config=.gitleaks.toml
work=$(mktemp -d)
trap 'rm -rf "${work:?}"' EXIT
stop() { echo "secret scan: $1" >&2; exit 1; }

[ -f "$config" ] || stop "$config is missing"
[ ! -e .gitleaksignore ] || stop ".gitleaksignore is not used here; put an exact entry with a reason in $config"
[ "$(git rev-parse --is-shallow-repository)" = false ] || stop "the checkout is shallow; fetch the full history"

failed=0
# scan NAME SUBCOMMAND ARGS...   exit 0: clean, 9: findings, anything else: the scan itself failed.
scan() {
  local name=$1 status=0
  shift
  "$gitleaks" "$@" --config "$config" --ignore-gitleaks-allow --redact=100 --no-banner --no-color --exit-code 9 \
    --report-format json --report-path "$work/$name.json" 2> "$work/$name.log" || status=$?
  [ "$status" = 0 ] || [ "$status" = 9 ] || stop "the $name scan failed (exit $status)"
  # gitleaks exits 0 when git fails or a file cannot be read, so an error line in its log is a failure here.
  ! grep -qE ' (ERR|FTL) ' "$work/$name.log" || stop "the $name scan reported an error and may be incomplete"
  jq -r '.[] | "FOUND \(.RuleID): \(.File) line \(.StartLine) \(.Commit[0:12])"' "$work/$name.json"
  [ "$status" = 0 ] || failed=1
}

# Self-check: a key made up on the spot must be found, or a clean result would mean nothing.
mkdir "$work/canary"
printf 'token = "%s_%s"\n' ghp "$(printf 'canary-%s' "$$-$RANDOM" | sha256sum | cut -c1-36)" > "$work/canary/settings.py"
status=0
"$gitleaks" dir "$work/canary" --config "$config" --redact=100 --no-banner --exit-code 9 > /dev/null 2>&1 || status=$?
[ "$status" = 9 ] || stop "self-check failed: a planted fake key was not found (exit $status)"

scan commits git . --log-opts=HEAD
# Merges and commits that only delete text are not in this count, so it is not compared with git's own.
count=$(sed -nE 's/.* ([1-9][0-9]*) commits scanned.*/\1/p' "$work/commits.log")
[ -n "$count" ] || stop "no commit was scanned"
scan files dir .

[ "$failed" = 0 ] || stop "possible secret found. If it is real, treat it as exposed: revoke it first, then remove it."
echo "secret scan: clean ($count commits and the checked-out files)"

#!/usr/bin/env bash
# Secret scan for CI: the history behind HEAD, then the checked-out files.
#   secret-scan.sh GITLEAKS_BINARY [REPORT]     run from the repository root, with full history
# Covered: the text every commit added, for a merge the text it added to its first parent, and the files as they are
# now. On a pull request HEAD is GitHub's merge of the change into main, so that is the change's own commits,
# including a key added and then removed, and main.
# Not covered: files that git or gitleaks treats as binary, files the gitleaks defaults skip by name (such as lock
# files and images), the inside of archives, and other branches.
# It fails on a finding and on anything that leaves the scan incomplete or its report inconsistent. The log shows a
# number, a commit and a line for each finding, never the text, the file name or the rule, which come from the
# repository. For those, run it on your own machine with REPORT, a new private file outside the repository.
# Allowed text: .gitleaks.toml only, one exact entry each, with a reason.
set -euo pipefail
gitleaks=${1:?usage: secret-scan.sh GITLEAKS_BINARY [REPORT]}
report=${2:-}
config=.gitleaks.toml
umask 077
work=$(mktemp -d)
trap 'rm -rf "${work:?}"' EXIT
stop() { echo "secret scan: $1" >&2; exit 1; }

[ -z "$report" ] || [ -z "${CI:-}" ] || stop "a detailed report is for your own machine, not for CI"
[ -f "$config" ] || stop "$config is missing"
[ ! -e .gitleaksignore ] || stop ".gitleaksignore is not used here; put an exact entry with a reason in $config"
[ "$(git rev-parse --is-shallow-repository)" = false ] || stop "the checkout is shallow; fetch the full history"
[ -z "$report" ] || (set -o noclobber; : > "$report") 2> /dev/null || stop "the report file exists or cannot be made"

# scan NAME SUBCOMMAND ARGS...   sets found to the number of findings; stops unless the scan is complete.
scan() {
  local name=$1 status=0 logged
  shift
  "$gitleaks" "$@" --config "$config" --ignore-gitleaks-allow --redact=100 --no-banner --no-color --exit-code 9 \
    --report-format json --report-path "$work/$name.json" 2> "$work/$name.log" || status=$?
  [ "$status" = 0 ] || [ "$status" = 9 ] || stop "the $name scan failed (exit $status)"
  # gitleaks exits 0 when git fails or a file cannot be read, so an error line in its log is a failure here.
  ! grep -qE ' (ERR|FTL) ' "$work/$name.log" || stop "the $name scan reported an error and may be incomplete"
  # The exit code, the log and the report must agree.
  found=$(jq -er 'if type == "array" and all(.[]; (.RuleID | type == "string" and length > 0)
    and (.File | type == "string") and (.StartLine | type == "number") and (.Commit | type == "string"))
    then length else error("shape") end' "$work/$name.json" 2> /dev/null) || stop "the $name report cannot be read"
  logged=$(sed -nE 's/.* leaks found: ([0-9]+)$/\1/p; s/.* no leaks found$/0/p' "$work/$name.log")
  [ "$logged" = "$found" ] || stop "the $name report and log disagree"
  if [ "$found" = 0 ]; then [ "$status" = 0 ]; else [ "$status" = 9 ]; fi || stop "the $name report and exit code disagree"
}
history=(--log-opts="HEAD --diff-merges=first-parent")

# Self-check: a key made up on the spot, which existed only in an earlier merge commit, must be found, or a clean
# result would mean nothing.
c="$work/canary"
g() { git -C "$c" -c user.name=check -c user.email=check@example.invalid -c commit.gpgsign=false "$@" > /dev/null 2>&1; }
{
  git init -q "$c" && echo 1 > "$c/a" && g add a && g commit -m 1 && g checkout -b side && echo 2 > "$c/b" && g add b &&
  g commit -m 2 && g checkout - && echo 3 > "$c/d" && g add d && g commit -m 3 && g merge --no-ff --no-commit side &&
  printf 'token = "%s_%s"\n' ghp "$(printf 'canary-%s' "$$-$RANDOM" | sha256sum | cut -c1-36)" > "$c/key" &&
  g add key && g commit -m 4 && g rm key && g commit -m 5
} || stop "the self-check could not be set up"
scan self-check git "$c" "${history[@]}"
[ "$found" -gt 0 ] || stop "self-check failed: a planted fake key was not found"

total=0
for part in history files; do
  if [ "$part" = history ]; then scan history git . "${history[@]}"; else scan files dir .; fi
  total=$((total + found))
  jq -r --arg part "$part" 'to_entries[] | "possible secret \(.key + 1) in the \($part): line \(.value.StartLine)"
    + (if (.value.Commit | test("^[0-9a-f]{40,64}$")) then ", commit \(.value.Commit[0:12])" else "" end)' "$work/$part.json"
  [ -z "$report" ] || jq -r '.[] | [.RuleID, .File, .StartLine, .Commit] | @tsv' "$work/$part.json" >> "$report"
done
count=$(sed -nE 's/.* ([1-9][0-9]*) commits scanned\.?$/\1/p' "$work/history.log")
[ -n "$count" ] || stop "no commit was scanned"

[ "$total" = 0 ] || stop "$total possible secret(s). If one is real, treat it as exposed: revoke it first, then remove it. For the file and rule, run this script on your own machine with a report file."
echo "secret scan: clean ($count commits that add text, and the checked-out files)"

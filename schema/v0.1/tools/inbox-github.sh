#!/usr/bin/env bash
# Read-only: find open structured requests waiting for PRINCIPAL on GitHub, via the broker (GET only).
# Reads the authoritative lists, never the search index (it lags): every repository of the installation, its issues and
# pull requests (any state, any age), and all their conversation comments, every page.
# usage: tools/inbox-github.sh PRINCIPAL [DAYS]   (DAYS is ignored: an open request is never too old to read)
# Output contains comment metadata only after filtering by inbox.mjs; the snapshot itself is never printed on success.
# Any failed read prints the snapshot with read_error and exits 3: never an empty fresh inbox.
set -uo pipefail
umask 077
HERE="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
BROKER="${ABOS_GH_BROKER:-$HOME/.ai-business-os/bin/abos-gh-app}"
HOME_DIR="${ABOS_HOME:-$HOME/.ai-business-os}"
principal="${1:-}"; days="${2:-14}"
[[ "$principal" =~ ^(human|agent|service):[A-Za-z0-9._-]+$ && "$days" =~ ^[0-9]+$ ]] || { echo "usage: inbox-github.sh PRINCIPAL [DAYS]" >&2; exit 2; }
OWNER="${ABOS_OWNER:-$(cat "$HOME_DIR/config/owner" 2>/dev/null || true)}"
[ -n "$OWNER" ] || { echo "inbox-github: set ABOS_OWNER or $HOME_DIR/config/owner" >&2; exit 2; }
[[ "$OWNER" =~ ^[A-Za-z0-9-]+$ ]] || { echo "inbox-github: bad owner" >&2; exit 2; }
observed="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
# A scope mismatch is its own exit (4), so a caller can skip this one owner and go on: it is not an unreadable source.
scope_fail() { jq -n --arg o "$observed" --arg e "$1" '{mode: "live", observed_at: $o, records: [], read_error: $e}'; exit 4; }
fail() { jq -n --arg o "$observed" --arg e "$1" '{mode: "live", observed_at: $o, records: [], read_error: $e}'; exit 3; }

tmp="$(mktemp -d "${TMPDIR:-/tmp}/inbox.XXXXXX" 2>/dev/null || TMPDIR=/tmp mktemp -d)" || exit 3; trap 'rm -rf "$tmp"' EXIT
# What every row must carry. An account GitHub no longer has is null, or null in both parts.
ROW='((.id | type) == "number" and ((.html_url // "") | type) == "string" and ((.html_url // "") | startswith("https://")) and (has("user") and (.user == null or ((.user | type) == "object" and (((.user.login | type) == "string" and (.user.id | type) == "number") or ((.user | has("login") and has("id")) and .user.login == null and .user.id == null))))) and ((.created_at | type) == "string" and (.created_at | test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T"))) and ((.updated_at | type) == "string" and (.updated_at | test("^[0-9]{4}-[0-9]{2}-[0-9]{2}T"))) and has("body") and (.body == null or (.body | type) == "string"))'
rows() { jq -rs "if length == 1 then .[0] | (if type == \"object\" then .repositories else . end) | if type == \"array\" and all(.[]; type == \"object\") then length else error(\"not a list\") end else error(\"not one document\") end" "$tmp/page" 2>/dev/null; }
# GitHub can serve text jq cannot decode (half of a surrogate pair). One such body must not fail the whole read: it is emptied and
# marked, and the rest of the page stays. A page that is not one JSON document is still unreadable.
decodable() {
  node -e 'const fs = require("fs"); const f = process.argv[1]; const x = JSON.parse(fs.readFileSync(f, "utf8"));
    if (Array.isArray(x)) for (const r of x) if (r && typeof r === "object" && typeof r.body === "string" && !r.body.isWellFormed()) { r.body = null; r.body_unreadable = true; }
    fs.writeFileSync(f, JSON.stringify(x, (k, v) => (typeof v === "string" ? v.toWellFormed() : v)));' "$tmp/page" 2>/dev/null </dev/null
}
# pages PATH FILTER OUT: append FILTER's rows (one JSON per line) from every page, up to two empty ones in a row. A page that is
# not exactly one list of objects, or a short page with more after it, is a failed read. Creation order, so an update during
# the read cannot move a row past an unread page. The broker gets no standard input, so it cannot eat a loop's.
pages() {
  local n=1 count last=100
  : >"$3"
  while :; do
    "$BROKER" api "$1&page=$n" >"$tmp/page" 2>/dev/null </dev/null || return 1
    # jq refuses some halves of a pair and quietly replaces others, so any page that has one is checked first.
    if grep -qiE '\\u(d[89a-f])' "$tmp/page"; then decodable || return 1; fi
    count=$(rows) || return 1
    [[ "$count" =~ ^[0-9]+$ ]] || return 1
    if [ "$count" -eq 0 ]; then [ "$last" -ne 0 ] || return 0
    else [ "$last" -eq 100 ] && [ "$count" -le 100 ] || return 1; fi
    jq -c "$2" "$tmp/page" >>"$3" 2>/dev/null || return 1
    last=$count; n=$((n + 1)); [ "$n" -le 1000 ] || return 1
  done
}
# An empty page still gives its total, as a row with no name, so a list with no rows and a total above 0 is seen as incomplete.
pages "/installation/repositories?per_page=100" '.total_count as $t | if (.repositories | length) == 0 then [$t, null] else (.repositories[] | [$t, .full_name]) end' "$tmp/repos" || fail "repository list unreadable"
# Complete: as many names as the total says, none twice. Anything short is a failed read (exit 3), never a scope mismatch.
jq -es 'length > 0 and (map(select(.[1] != null)) as $r | ($r | length) == .[0][0] and ($r | map(.[1]) | unique | length) == ($r | length))' "$tmp/repos" >/dev/null 2>&1 || fail "repository list incomplete"
jq -r '.[1] | select(. != null)' "$tmp/repos" >"$tmp/names" || fail "repository list unreadable"
# No repository at all is complete only for a caller that said what it expects (then it is a scope mismatch, below); otherwise as before.
[ -s "$tmp/names" ] || [ -n "${ABOS_EXPECT_REPOS:-}" ] || fail "repository list incomplete"
# ABOS_EXPECT_REPOS (owner/repo, space or line separated): the list just read, the one every request below walks, must equal it
# (names compared without case) before any issue or comment is requested. There is no second listing to disagree with it.
if [ -n "${ABOS_EXPECT_REPOS:-}" ]; then
  tr -s '[:space:]' '\n' <<<"$ABOS_EXPECT_REPOS" | grep -v '^$' | tr 'A-Z' 'a-z' | sort -u >"$tmp/expected"
  tr 'A-Z' 'a-z' <"$tmp/names" | sort -u | cmp -s - "$tmp/expected" || scope_fail "installation repositories differ from the expected set"
fi
# A repository the business configured must be one we can read.
: >"$tmp/listed"
REPOS_FILE="${ABOS_REPOS_FILE:-$HOME_DIR/config/repos}"   # a pass for another owner names no list of this owner's repositories
if [ -f "$REPOS_FILE" ]; then
  tr -s '[:space:]' '\n' <"$REPOS_FILE" >"$tmp/configured" || fail "configured repositories unreadable"
  while IFS= read -r r <&3 || [ -n "$r" ]; do
    [ -n "$r" ] || continue
    case "$r" in */*) ;; *) r="$OWNER/$r" ;; esac
    grep -qxiF -- "$r" "$tmp/names" || fail "configured repository not readable: $r"
    printf '%s\n' "$r" >>"$tmp/listed"
  done 3<"$tmp/configured"
fi
: >"$tmp/records"; : >"$tmp/done"
while IFS= read -r repo <&4 || [ -n "$repo" ]; do
  [[ "$repo" =~ ^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$ ]] || fail "unexpected repository name"
  pages "/repos/$repo/issues?state=all&sort=created&direction=asc&per_page=100" ".[] | if ((.number | type) == \"number\" and (.comments | type) == \"number\" and $ROW) then {number, comments, id, html_url, user: {login: .user.login, id: .user.id}, created_at, updated_at, body} + (if .body_unreadable == true then {body_unreadable: true} else {} end) else error(\"bad issue\") end" "$tmp/issues" || fail "issues unreadable: $repo"
  # A repository the business listed has issues: an empty list cannot be told from one cut short.
  if [ ! -s "$tmp/issues" ] && grep -qxiF -- "$repo" "$tmp/listed"; then fail "issues incomplete: $repo"; fi
  [ -s "$tmp/issues" ] || { echo "$repo" >>"$tmp/done"; continue; }
  # All comments, not only recent ones: an old request on an active thread is still open.
  pages "/repos/$repo/issues/comments?sort=created&direction=asc&per_page=100" ".[] | if $ROW then {n: (.issue_url | split(\"/\") | last | tonumber), id, html_url, user: {login: .user.login, id: .user.id}, created_at, updated_at, body} + (if .body_unreadable == true then {body_unreadable: true} else {} end) else error(\"bad comment\") end" "$tmp/comments" || fail "comments unreadable: $repo"
  # A row that comes back twice pushed another one out, whatever the count says.
  jq -en --slurpfile i "$tmp/issues" --slurpfile c "$tmp/comments" 'def once(f): (map(f) | unique | length) == length; ($i | once(.number) and once(.id)) and ($c | once(.id))' >/dev/null 2>&1 || fail "rows repeated: $repo"
  # Fewer comments than a thread counts means something was not read.
  jq -n --slurpfile i "$tmp/issues" --slurpfile c "$tmp/comments" '($c | unique_by(.id) | group_by(.n) | map({key: (.[0].n | tostring), value: length}) | from_entries) as $have
    | if all($i[]; ($have[.number | tostring] // 0) >= .comments) then empty else error("short") end' >/dev/null 2>&1 || fail "comments incomplete: $repo"
  # Every commented thread must be in the issue list (unless the comment arrived during the read).
  jq -n --arg o "$observed" --slurpfile i "$tmp/issues" --slurpfile c "$tmp/comments" '($i | map({key: (.number | tostring), value: true}) | from_entries) as $on
    | if all($c[]; $on[.n | tostring] or .created_at >= $o) then empty else error("short") end' >/dev/null 2>&1 || fail "issues incomplete: $repo"
  # Over one page, a deletion during the read can move a row past an unread page: the same list must come back.
  if [ "$(wc -l <"$tmp/issues")" -ge 100 ]; then
    pages "/repos/$repo/issues?state=all&sort=created&direction=asc&per_page=100" '.[] | {number, updated_at}' "$tmp/again" || fail "issues unreadable: $repo"
    jq -n --arg o "$observed" --slurpfile i "$tmp/issues" --slurpfile a "$tmp/again" '($i | map({key: (.number | tostring), value: true}) | from_entries) as $on | ($a | map({key: (.number | tostring), value: true}) | from_entries) as $now
      | if all($a[]; $on[.number | tostring] or .updated_at >= $o) and all($i[]; $now[.number | tostring]) then empty else error("changed") end' >/dev/null 2>&1 || fail "issues changed during the read: $repo"
  fi
  jq -c --arg r "$repo" --slurpfile i "$tmp/issues" '($i | map({key: (.number | tostring), value: true}) | from_entries) as $on | select($on[.n | tostring]) | .thread = ($r + "#" + (.n | tostring)) | del(.n)' "$tmp/comments" >>"$tmp/records" 2>/dev/null || fail "comments unreadable: $repo"
  # Over one page of comments, the same: a deletion while another arrives keeps the count and loses a row.
  if [ "$(wc -l <"$tmp/comments")" -ge 100 ]; then
    pages "/repos/$repo/issues/comments?sort=created&direction=asc&per_page=100" '.[] | {id, created_at}' "$tmp/again" || fail "comments unreadable: $repo"
    jq -en --arg o "$observed" --slurpfile c "$tmp/comments" --slurpfile a "$tmp/again" '($c | map({key: (.id | tostring), value: true}) | from_entries) as $had | ($a | map({key: (.id | tostring), value: true}) | from_entries) as $now | all($c[]; $now[.id | tostring]) and all($a[]; $had[.id | tostring] or .created_at >= $o)' >/dev/null 2>&1 || fail "comments changed during the read: $repo"
  fi
  jq -c --arg r "$repo" '.thread = ($r + "#" + (.number | tostring)) | del(.number, .comments)' "$tmp/issues" >>"$tmp/records" 2>/dev/null || fail "descriptions unreadable: $repo"
  echo "$repo" >>"$tmp/done"
done 4<"$tmp/names"
cmp -s "$tmp/names" "$tmp/done" || fail "not every repository was read"
snap="$tmp/snapshot"
jq -s --arg o "$observed" '{mode: "live", observed_at: $o, records: .}' "$tmp/records" >"$snap" || fail "snapshot not written"
dir="${ABOS_DIRECTORY:-$HOME_DIR/config/directory.json}"
# Without a directory nobody can be verified, so there is no inbox to report.
[ -f "$dir" ] || fail "directory not found"
alpha="$tmp/alpha"
node "$HERE/directory.mjs" alpha "$dir" >"$alpha" 2>/dev/null </dev/null || fail "directory unreadable"
jq -e --arg p "$principal" '.principals | has($p)' "$alpha" >/dev/null 2>&1 || fail "principal is not active in the directory"
dargs=(--directory "$alpha")
# The lead gets notices of unreadable envelopes that name no known recipient; with no lead set, everyone does.
lead="${ABOS_LEAD:-}"
if [ -z "$lead" ] && [ -e "$HOME_DIR/config/lead" ]; then lead="$(tr -d '[:space:]' <"$HOME_DIR/config/lead")"; [ -n "$lead" ] || fail "config/lead is empty"; fi
if [ -n "$lead" ]; then
  jq -e --arg l "$lead" '.principals | has($l)' "$alpha" >/dev/null 2>&1 || fail "lead is not in the directory"
  dargs+=(--lead "$lead")
fi
node "$HERE/inbox.mjs" "$snap" --principal "$principal" ${dargs[@]+"${dargs[@]}"} ${ABOS_INBOX_JSON:+--json} ${ABOS_INBOX_UNTRUSTED:+--untrusted}

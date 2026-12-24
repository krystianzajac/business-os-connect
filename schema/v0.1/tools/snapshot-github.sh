#!/usr/bin/env bash
# Authoritative read into an alpha snapshot (mode: live). Output contains comment bodies: keep it private.
# usage: tools/snapshot-github.sh OWNER/REPO NUMBER [COMMENT_ID] > snapshot.json
# With COMMENT_ID the exact comment is fetched by ID (not filtered from a page). If it cannot be
# obtained, or belongs to another issue, the snapshot carries read_error and the script exits 3:
# "requested source not obtained" is never presented as a fresh, empty read.
set -uo pipefail
BROKER="${ABOS_GH_BROKER:-$HOME/.ai-business-os/bin/abos-gh-app}"
repo="${1:-}"; num="${2:-}"; only="${3:-}"
[[ "$repo" =~ ^[A-Za-z0-9-]+/[A-Za-z0-9._-]+$ && "$num" =~ ^[0-9]+$ && ( -z "$only" || "$only" =~ ^[0-9]+$ ) ]] || { echo "bad arguments" >&2; exit 2; }
observed="$(date -u +%Y-%m-%dT%H:%M:%SZ)"
shape='{id, user: {login: .user.login, id: .user.id}, created_at, updated_at, html_url, body}'
if [ -n "$only" ]; then
  if ! one=$("$BROKER" api "/repos/$repo/issues/comments/$only" 2>/dev/null) || [ -z "$one" ]; then
    jq -n --arg o "$observed" --arg id "$only" '{mode: "live", observed_at: $o, records: [], read_error: ("requested source not obtained: comment " + $id)}'; exit 3
  fi
  if [ "$(jq -r '.issue_url | split("/") | last' <<<"$one")" != "$num" ]; then
    jq -n --arg o "$observed" --arg id "$only" --arg n "$num" '{mode: "live", observed_at: $o, records: [], read_error: ("requested source not obtained: comment " + $id + " is not on #" + $n)}'; exit 3
  fi
  jq --arg o "$observed" "{mode: \"live\", observed_at: \$o, records: [ $shape ]}" <<<"$one"
else
  # Every page, until one has fewer than 100: a thread longer than one page is never presented as complete from its first page.
  failed() { jq -n --arg o "$observed" '{mode: "live", observed_at: $o, records: [], read_error: "source read failed"}'; exit 3; }
  all='[]'; n=1
  while :; do
    page=$("$BROKER" api "/repos/$repo/issues/$num/comments?per_page=100&page=$n") || failed
    count=$(jq -e 'if type == "array" then length else error("not a list") end' <<<"$page" 2>/dev/null) || failed
    all=$(printf '%s\n%s\n' "$all" "$page" | jq -cs '.[0] + .[1]') || failed
    [ "$count" -ge 100 ] || break
    n=$((n + 1)); [ "$n" -le 1000 ] || failed
  done
  jq --arg o "$observed" "{mode: \"live\", observed_at: \$o, records: [ .[] | $shape ]}" <<<"$all"
fi
